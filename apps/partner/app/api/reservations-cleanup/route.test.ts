import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@repo/data/payment-abandon', () => ({ abandonCheckout: vi.fn() }))
vi.mock('@repo/data/payment-confirm', () => ({ confirmPaidByRef: vi.fn() }))
vi.mock('@repo/data/commission-cap', () => ({ releaseAbandonedCapEntries: vi.fn().mockResolvedValue(0) }))
vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.hoisted(() => {
  process.env.CRON_SECRET = 'test-cron-secret'
})

import { GET } from './route'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { releaseAbandonedCapEntries } from '@repo/data/commission-cap'
import { abandonCheckout } from '@repo/data/payment-abandon'
import { confirmPaidByRef } from '@repo/data/payment-confirm'

const mockAuth = vi.mocked(auth)

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
  // Default: no stale pending/processing candidates.
  vi.mocked(prisma.reservation.findMany).mockResolvedValue([] as any)
  vi.mocked(abandonCheckout).mockResolvedValue({})
})

describe('GET /api/reservations-cleanup', () => {
  it('allows access with valid CRON_SECRET', async () => {
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 3 } as any)

    const request = new Request('http://localhost/api/reservations-cleanup', {
      headers: { authorization: 'Bearer test-cron-secret' },
    })

    const response = await GET(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.deleted).toBe(3)
  })

  it('allows access with authenticated session (no cron header)', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'user-1' } } as any)
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 0 } as any)

    const request = new Request('http://localhost/api/reservations-cleanup')
    const response = await GET(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.deleted).toBe(0)
  })

  it('returns 401 with no auth and no cron secret', async () => {
    const request = new Request('http://localhost/api/reservations-cleanup')
    const response = await GET(request)

    expect(response.status).toBe(401)
    const data = await response.json()
    expect(data.error).toBe('Unauthorized')
  })

  it('rejects wrong cron secret', async () => {
    const request = new Request('http://localhost/api/reservations-cleanup', {
      headers: { authorization: 'Bearer wrong-secret' },
    })

    const response = await GET(request)
    expect(response.status).toBe(401)
  })

  it('deletes stale reservations with correct status filters', async () => {
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 5 } as any)

    const request = new Request('http://localhost/api/reservations-cleanup', {
      headers: { authorization: 'Bearer test-cron-secret' },
    })

    await GET(request)

    const deleteCall = vi.mocked(prisma.reservation.deleteMany).mock.calls[0][0]
    const orConditions = deleteCall.where.OR

    // Should have 3 conditions: pending/processing, payment_failed, paid-in-cash
    expect(orConditions).toHaveLength(3)

    // First condition: pending + processing
    expect(orConditions[0].status.in).toContain('pending')
    expect(orConditions[0].status.in).toContain('processing')

    // Second condition: payment_failed
    expect(orConditions[1].status).toBe('payment_failed')

    // Third condition: paid-in-cash AND held (expired holds cleaned up alongside stale walk-ins)
    expect(orConditions[2].status.in).toContain('paid-in-cash')
    expect(orConditions[2].status.in).toContain('held')
  })

  describe('optional ?siteId= scope (track 036)', () => {
    const SITE = 'ce2e000000000000000000001'
    const whereOf = () => vi.mocked(prisma.reservation.deleteMany).mock.calls[0]![0]!.where as Record<string, unknown>

    it('scopes the sweep to one site for a cron-secret request and skips the cap release', async () => {
      vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)
      const response = await GET(
        new Request(`http://localhost/api/reservations-cleanup?siteId=${SITE}`, {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ deleted: 1, capReleased: 0, confirmed: 0, refunded: 0, skipped: 0, siteId: SITE })
      expect(whereOf().siteId).toBe(SITE)
      // The candidate selection carries the same scope as the delete.
      expect(vi.mocked(prisma.reservation.findMany).mock.calls[0]![0]!.where).toMatchObject({ siteId: SITE })
      // The deletable rule is unchanged inside the scope.
      expect(whereOf().OR).toHaveLength(3)
      expect(releaseAbandonedCapEntries).not.toHaveBeenCalled()
    })

    it('the unscoped cron sweep stays global and still releases cap entries', async () => {
      vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 0 } as any)
      await GET(
        new Request('http://localhost/api/reservations-cleanup', {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
      )
      expect(whereOf()).not.toHaveProperty('siteId')
      expect(releaseAbandonedCapEntries).toHaveBeenCalledTimes(1)
    })

    it('IGNORES the parameter on the session path (never a session-controlled scope)', async () => {
      mockAuth.mockResolvedValue({ user: { id: 'user-1' } } as any)
      vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 0 } as any)
      const response = await GET(new Request(`http://localhost/api/reservations-cleanup?siteId=${SITE}`))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ deleted: 0, capReleased: 0, confirmed: 0, refunded: 0, skipped: 0 })
      expect(whereOf()).not.toHaveProperty('siteId')
    })

    it('rejects a malformed siteId without deleting anything', async () => {
      const response = await GET(
        new Request('http://localhost/api/reservations-cleanup?siteId=nope', {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
      )
      expect(response.status).toBe(400)
      expect(prisma.reservation.deleteMany).not.toHaveBeenCalled()
    })

    it('an unauthenticated request with the parameter is still 401', async () => {
      const response = await GET(new Request(`http://localhost/api/reservations-cleanup?siteId=${SITE}`))
      expect(response.status).toBe(401)
      expect(prisma.reservation.deleteMany).not.toHaveBeenCalled()
    })
  })
  describe('payment verdicts before deleting (track 036 M2 / G1)', () => {
    const cron = () =>
      new Request('http://localhost/api/reservations-cleanup', { headers: { authorization: 'Bearer test-cron-secret' } })
    const deleteWhere = () => vi.mocked(prisma.reservation.deleteMany).mock.calls[0]![0]!.where as any

    beforeEach(() => {
      vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 0 } as any)
    })

    it('selects candidates with the original invariants (no till entries, no invoices, no occupied walk-in)', async () => {
      await GET(cron())
      const where = vi.mocked(prisma.reservation.findMany).mock.calls[0]![0]!.where as any
      expect(where.tillEntries).toEqual({ none: {} })
      expect(where.invoices).toEqual({ none: {} })
      expect(where.status.in).toEqual(['pending', 'processing'])
      expect(where.operationalStatus.notIn).toEqual(expect.arrayContaining(['walked-in', 'checked-in']))
      expect(where.createdAt.lt).toBeInstanceOf(Date)
    })

    it('asks the provider before deleting and deletes only the deletable ids, re-applying the filter', async () => {
      vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r-del' }, { id: 'r-unk' }] as any)
      vi.mocked(abandonCheckout).mockResolvedValue({
        'r-del': { verdict: 'deletable' },
        'r-unk': { verdict: 'unknown' },
      })
      vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

      const res = await GET(cron())
      expect(abandonCheckout).toHaveBeenCalledWith('reservation', ['r-del', 'r-unk'])
      const first = deleteWhere().OR[0]
      expect(first.id).toEqual({ in: ['r-del'] })
      // the original filter is re-applied next to the verdict (a row that changed is not deleted)
      expect(first.status.in).toEqual(['pending', 'processing'])
      expect(first.operationalStatus.notIn).toEqual(expect.arrayContaining(['walked-in', 'checked-in']))
      expect(deleteWhere().tillEntries).toEqual({ none: {} })
      expect(deleteWhere().invoices).toEqual({ none: {} })
      expect(await res.json()).toMatchObject({ deleted: 1, confirmed: 0, skipped: 1 })
    })

    it('a PAID verdict confirms the payment and is NOT deleted', async () => {
      vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r-paid' }] as any)
      vi.mocked(abandonCheckout).mockResolvedValue({ 'r-paid': { verdict: 'paid', paidRef: 'tr_paid1' } })
      vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'confirmed' } as any)

      const res = await GET(cron())
      expect(confirmPaidByRef).toHaveBeenCalledWith('tr_paid1')
      expect(deleteWhere().OR[0].id).toEqual({ in: [] })
      expect(await res.json()).toMatchObject({ confirmed: 1, skipped: 0 })
    })

    it('a paid payment the guarded confirm had to refund is counted separately, never deleted', async () => {
      vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r-paid' }] as any)
      vi.mocked(abandonCheckout).mockResolvedValue({ 'r-paid': { verdict: 'paid', paidRef: 'tr_paid1' } })
      vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'orphan_refunded' } as any)
      const res = await GET(cron())
      expect(deleteWhere().OR[0].id).toEqual({ in: [] })
      expect(await res.json()).toMatchObject({ confirmed: 0, refunded: 1 })
    })

    it('a confirm that throws is skipped (kept, retried next run) and does not abort the sweep', async () => {
      vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r-paid' }, { id: 'r-del' }] as any)
      vi.mocked(abandonCheckout).mockResolvedValue({
        'r-paid': { verdict: 'paid', paidRef: 'tr_paid1' },
        'r-del': { verdict: 'deletable' },
      })
      vi.mocked(confirmPaidByRef).mockRejectedValue(new Error('db down'))
      const res = await GET(cron())
      expect(deleteWhere().OR[0].id).toEqual({ in: ['r-del'] })
      expect(await res.json()).toMatchObject({ skipped: 1 })
    })

    it('an UNKNOWN verdict deletes nothing for that row', async () => {
      vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r-unk' }] as any)
      vi.mocked(abandonCheckout).mockResolvedValue({ 'r-unk': { verdict: 'unknown' } })
      const res = await GET(cron())
      expect(deleteWhere().OR[0].id).toEqual({ in: [] })
      expect(confirmPaidByRef).not.toHaveBeenCalled()
      expect(await res.json()).toMatchObject({ skipped: 1 })
    })

    it('does not consult the provider when there are no candidates', async () => {
      await GET(cron())
      expect(abandonCheckout).not.toHaveBeenCalled()
    })

    it('returns 503 when CRON_SECRET is unset at module load', async () => {
      vi.resetModules()
      const saved = process.env.CRON_SECRET
      delete process.env.CRON_SECRET
      try {
        const { GET: bare } = await import('./route')
        const res = await bare(cron())
        expect(res.status).toBe(503)
      } finally {
        process.env.CRON_SECRET = saved
      }
    })
  })
})
