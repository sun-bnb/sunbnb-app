import { describe, it, expect, vi, beforeEach } from 'vitest'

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

const mockAuth = vi.mocked(auth)

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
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
      expect(await response.json()).toEqual({ deleted: 1, capReleased: 0, siteId: SITE })
      expect(whereOf().siteId).toBe(SITE)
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
      expect(await response.json()).toEqual({ deleted: 0, capReleased: 0 })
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
})
