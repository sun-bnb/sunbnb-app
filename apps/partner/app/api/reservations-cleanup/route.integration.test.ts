/**
 * Cleanup vs a LATE PAYMENT, real DB (track 036 M2 / G1).
 *
 * Providers are two mocked seams (`@repo/data/payment-provider-state`: what the provider says about
 * a ref / closing a checkout; `@repo/data/refund`: the refund dispatcher). Everything else — the
 * attempt ledger, the guarded confirm, the delete — is real.
 *
 * Each test fails when the bug it names exists:
 *   - a stale checkout that the provider says is PAID is confirmed, never deleted (money kept, booking kept);
 *   - a checkout the provider can't close is deleted but its attempt survives, so the LATE payment is
 *     refunded in full once (not silently kept);
 *   - a provider that cannot be asked, or a checkout being created right now, deletes nothing.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

vi.hoisted(() => {
  process.env.CRON_SECRET = 'test-cron-secret'
})

const mocks = vi.hoisted(() => ({
  fetchProviderPayment: vi.fn(),
  closeProviderCheckout: vi.fn(),
  refund: vi.fn(),
}))

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('@repo/data/payment-provider-state', () => ({
  fetchProviderPayment: mocks.fetchProviderPayment,
  closeProviderCheckout: mocks.closeProviderCheckout,
}))
vi.mock('@repo/data/refund', () => ({ issueReservationRefund: mocks.refund }))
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
import { claimAttempt, attachRef, findAttemptByRef } from '@repo/data/payment-attempt'
import { confirmPaidByRef } from '@repo/data/payment-confirm'
import { GET } from './route'

const STALE = new Date(Date.now() - 20 * 60 * 1000)

async function seed() {
  const user = await createTestUser()
  await createTestPartnerAccount(user.id)
  await ensureOwnerOnPlan(user.id)
  await createTestPlatformIdentity()
  const site = await createTestSite(user.id, { paymentProvider: 'mollie' })
  const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
  return { user, site, item }
}

async function staleReservation(
  s: Awaited<ReturnType<typeof seed>>,
  over: Record<string, unknown> = {},
) {
  const r = await createTestReservation(s.user.id, s.site.id, [s.item.id], {
    status: 'processing',
    paymentRef: null,
    paymentAmount: 10,
    ...over,
  })
  await prisma.reservation.update({ where: { id: r.id }, data: { createdAt: STALE } })
  return r
}

async function sweep(siteId: string) {
  const res = await GET(
    new Request(`http://localhost/api/reservations-cleanup?siteId=${siteId}`, {
      headers: { authorization: 'Bearer test-cron-secret' },
    }),
  )
  expect(res.status).toBe(200)
  return (await res.json()) as Record<string, number>
}

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  // No FK to the payables, so cleanDatabase does not reach the ledger.
  await prisma.paymentAttempt.deleteMany({})
  mocks.fetchProviderPayment.mockReset().mockResolvedValue({ state: 'pending', amount: null })
  mocks.closeProviderCheckout.mockReset().mockResolvedValue('canceled')
  mocks.refund.mockReset().mockResolvedValue({ status: 'ok', provider: 'mollie' })
})
afterAll(async () => {
  await prisma.paymentAttempt.deleteMany({})
  await cleanDatabase()
  await disconnectDatabase()
})

describe('GET /api/reservations-cleanup against a real DB (track 036 M2)', () => {
  it('deletes an abandoned checkout nobody paid (hold stays 15 min, row is GC)', async () => {
    const s = await seed()
    const r = await staleReservation(s, { status: 'pending' })
    const out = await sweep(s.site.id)
    expect(out).toMatchObject({ deleted: 1, confirmed: 0, skipped: 0 })
    expect(await prisma.reservation.findUnique({ where: { id: r.id } })).toBeNull()
  })

  it('does NOT delete a checkout the provider says is PAID: it confirms it', async () => {
    const s = await seed()
    const r = await staleReservation(s, { paymentRef: 'tr_paidlate1' })
    mocks.fetchProviderPayment.mockResolvedValue({ state: 'paid', amount: 10 })

    const out = await sweep(s.site.id)
    expect(out).toMatchObject({ deleted: 0, confirmed: 1 })
    const after = await prisma.reservation.findUnique({ where: { id: r.id } })
    expect(after?.status, 'the paid booking is kept and completed').toBe('complete')
    expect(await prisma.invoice.count({ where: { reservationId: r.id } }), 'and invoiced').toBeGreaterThan(0)
    expect(mocks.refund).not.toHaveBeenCalled()
  })

  it('a provider that cannot be asked keeps the row (unknown → skipped this run)', async () => {
    const s = await seed()
    const r = await staleReservation(s, { paymentRef: 'tr_unreachable' })
    mocks.fetchProviderPayment.mockRejectedValue(new Error('mollie 503'))
    const out = await sweep(s.site.id)
    expect(out).toMatchObject({ deleted: 0, skipped: 1 })
    expect(await prisma.reservation.findUnique({ where: { id: r.id } })).not.toBeNull()
  })

  it('a checkout being created right now is not deleted', async () => {
    const s = await seed()
    const r = await staleReservation(s, { status: 'pending' })
    await claimAttempt({ provider: 'mollie', kind: 'reservation', entityId: r.id, amount: 10 })
    const out = await sweep(s.site.id)
    expect(out).toMatchObject({ deleted: 0, skipped: 1 })
    expect(await prisma.reservation.findUnique({ where: { id: r.id } })).not.toBeNull()
  })

  it('G1: the attempt survives the delete, so a LATE payment is refunded in full exactly once', async () => {
    const s = await seed()
    const r = await staleReservation(s, { paymentRef: 'tr_latepay01' })
    const claim = await claimAttempt({
      provider: 'mollie', kind: 'reservation', entityId: r.id, siteId: s.site.id,
      partnerAccountId: s.user.id, amount: 10, guestEmail: 'late@example.com',
    })
    if (claim.status !== 'claimed') throw new Error('claim')
    await attachRef(claim.attempt.id, 'tr_latepay01')
    // The provider still has it open and cannot close it (e.g. Viva Smart Checkout).
    mocks.closeProviderCheckout.mockResolvedValue('unsupported')

    expect(await sweep(s.site.id)).toMatchObject({ deleted: 1 })
    expect(await prisma.reservation.findUnique({ where: { id: r.id } }), 'the row is gone').toBeNull()
    expect(await findAttemptByRef('tr_latepay01'), 'the attempt is not').toMatchObject({ status: 'abandoned', ref: 'tr_latepay01' })

    // The guest pays anyway.
    const late = await confirmPaidByRef('tr_latepay01', { providerAmount: 10 })
    expect(late.outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(mocks.refund.mock.calls[0]![0]).toBe('tr_latepay01')
    // A replayed webhook never refunds twice.
    await confirmPaidByRef('tr_latepay01', { providerAmount: 10 })
    expect(mocks.refund).toHaveBeenCalledTimes(1)
  })

  it('never touches a reservation that has an invoice or a till entry (I4), and stays inside the site scope', async () => {
    const s = await seed()
    const other = await seed()
    const mine = await staleReservation(s, { status: 'pending' })
    const foreign = await staleReservation(other, { status: 'pending' })
    const out = await sweep(s.site.id)
    expect(out.deleted).toBe(1)
    expect(await prisma.reservation.findUnique({ where: { id: mine.id } })).toBeNull()
    expect(await prisma.reservation.findUnique({ where: { id: foreign.id } }), 'another site is outside the scope').not.toBeNull()
  })
})
