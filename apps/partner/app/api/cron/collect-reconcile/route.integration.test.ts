/**
 * Card-present recovery sweep, real DB + the in-process Viva terminal stub (track 036 M6 / G4).
 *
 * The stub store lives in THIS process, which is exactly why the sweep runs in the partner app.
 * Each test fails when the bug it names exists:
 *   - an approved sale nobody polled is collected + invoiced by the sweep (not left `processing`);
 *   - a declined one reverts to unsettled cash (bed kept, ref cleared);
 *   - one that never resolves is left completely alone;
 *   - a sale touched < 2 minutes ago is not ours yet; a second pass changes nothing.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

vi.hoisted(() => {
  process.env.CRON_SECRET = 'test-cron-secret'
  process.env.VIVA_MODE = 'stub'
})
vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@repo/data/email', () => ({ sendEmail: vi.fn().mockResolvedValue({ id: 'mock' }) }))
vi.mock('@repo/data/reservation-emails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/data/reservation-emails')>()),
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))

import { cleanDatabase, disconnectDatabase, prisma } from '@/app/test/setup'
import {
  createTestUser,
  createTestPartnerAccount,
  createTestSite,
  createTestInventoryItem,
  createTestReservation,
  createTestPlatformIdentity,
  ensureOwnerOnPlan,
} from '@/app/test/fixtures'
import { getVivaClient, stubState } from '@repo/data/viva'
import { GET } from './route'

async function seed() {
  const user = await createTestUser()
  await createTestPartnerAccount(user.id)
  await ensureOwnerOnPlan(user.id)
  await createTestPlatformIdentity()
  const site = await createTestSite(user.id, { paymentProvider: 'viva' })
  const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
  return { user, site, item }
}

/** A walk-in mid card collection: `processing`, a `viva_` ref whose stub session exists. */
async function collecting(s: Awaited<ReturnType<typeof seed>>, outcome: 'approved' | 'declined' | 'pending', ageMinutes = 5) {
  const sessionId = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`
  await getVivaClient().createSale({
    sessionId, terminalId: 't1', cashRegisterId: 'c1', amount: 1000, merchantReference: 'x',
    isvDetails: { amount: 0 },
  } as any)
  if (outcome !== 'pending') stubState.resolveNow(sessionId, outcome)
  const r = await createTestReservation(s.user.id, s.site.id, [s.item.id], {
    status: 'processing',
    paymentRef: `viva_${sessionId}`,
    paymentAmount: 10,
    operationalStatus: 'walked-in',
  })
  await prisma.$executeRawUnsafe(
    `UPDATE "Reservation" SET "updatedAt" = now() - interval '${ageMinutes} minutes' WHERE id = '${r.id}'`,
  )
  return r
}

const sweep = async (siteId: string) => {
  const res = await GET(
    new Request(`http://localhost/api/cron/collect-reconcile?siteId=${siteId}`, {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, number>
}

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  stubState.reset()
})
afterAll(async () => {
  stubState.reset()
  await cleanDatabase()
  await disconnectDatabase()
})

describe('GET /api/cron/collect-reconcile against a real DB', () => {
  it('collects an APPROVED sale staff never polled: complete + invoiced; a second pass is a no-op', async () => {
    const s = await seed()
    const r = await collecting(s, 'approved')

    expect(await sweep(s.site.id)).toMatchObject({ checked: 1, collected: 1, reverted: 0 })
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
    expect(after.status).toBe('complete')
    expect(after.paymentRef).toBe(r.paymentRef)
    const invoices = await prisma.invoice.count({ where: { reservationId: r.id } })
    expect(invoices).toBeGreaterThan(0)

    expect(await sweep(s.site.id)).toMatchObject({ checked: 0, collected: 0 })
    expect(await prisma.invoice.count({ where: { reservationId: r.id } }), 'no second set of invoices').toBe(invoices)
  })

  it('reverts a DECLINED sale to unsettled cash: bed kept, ref cleared, nothing invoiced', async () => {
    const s = await seed()
    const r = await collecting(s, 'declined')

    expect(await sweep(s.site.id)).toMatchObject({ checked: 1, reverted: 1, collected: 0 })
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id }, include: { items: true } })
    expect(after.status).toBe('paid-in-cash')
    expect(after.paymentRef).toBeNull()
    expect(after.items.map((i) => i.id)).toEqual([s.item.id])
    expect(await prisma.invoice.count({ where: { reservationId: r.id } })).toBe(0)
  })

  it('leaves an UNDECIDED sale completely alone (never reverts or completes on an unknown outcome)', async () => {
    const s = await seed()
    const r = await collecting(s, 'pending')
    expect(await sweep(s.site.id)).toMatchObject({ checked: 1, undecided: 1, collected: 0, reverted: 0 })
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
    expect(after.status).toBe('processing')
    expect(after.paymentRef).toBe(r.paymentRef)
  })

  it('does not touch a sale touched less than 2 minutes ago (staff may still be polling)', async () => {
    const s = await seed()
    const r = await collecting(s, 'approved', 0)
    expect(await sweep(s.site.id)).toMatchObject({ checked: 0 })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('processing')
  })
})
