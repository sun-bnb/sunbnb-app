import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.hoisted(() => {
  process.env.CRON_SECRET = 'test-cron-secret'
})

import { GET } from './route'
import prisma from '@repo/data/PrismaCient'
import { reverifyAndFinalizeReservation } from '@repo/data/reservation-payment'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import { sweepCollectRollbacks } from '@repo/data/collect-sweep'

const SITE = 'ce2e000000000000000000001'
const call = (qs = '', secret: string | null = 'test-cron-secret') =>
  GET(new Request(`http://localhost/api/cron/collect-reconcile${qs}`, secret ? { headers: { authorization: `Bearer ${secret}` } } : {}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(prisma.reservation.findMany).mockResolvedValue([] as any)
  vi.mocked(applyTransition).mockResolvedValue({ outcome: 'applied' } as any)
})

describe('GET /api/cron/collect-reconcile', () => {
  it('401 without the bearer secret, 401 for a wrong one, and never touches the DB', async () => {
    expect((await call('', null)).status).toBe(401)
    expect((await call('', 'wrong')).status).toBe(401)
    expect(prisma.reservation.findMany).not.toHaveBeenCalled()
  })

  it('503 when CRON_SECRET is unset at module load', async () => {
    vi.resetModules()
    const saved = process.env.CRON_SECRET
    delete process.env.CRON_SECRET
    try {
      const { GET: bare } = await import('./route')
      const res = await bare(new Request('http://localhost/api/cron/collect-reconcile', { headers: { authorization: 'Bearer undefined' } }))
      expect(res.status).toBe(503)
    } finally {
      process.env.CRON_SECRET = saved
    }
  })

  it('selects processing card-present refs older than 2 minutes (viva_ / stripe_pi_ only)', async () => {
    const before = Date.now()
    await call()
    const where = vi.mocked(prisma.reservation.findMany).mock.calls[0]![0]!.where as any
    expect(where.status).toBe('processing')
    expect(where.OR).toEqual([
      { paymentRef: { startsWith: 'viva_' } },
      { paymentRef: { startsWith: 'stripe_pi_' } },
    ])
    const cutoff = (where.updatedAt.lt as Date).getTime()
    expect(cutoff).toBeLessThanOrEqual(before - 2 * 60 * 1000 + 50)
    expect(cutoff).toBeGreaterThan(before - 3 * 60 * 1000)
    expect(where).not.toHaveProperty('siteId')
  })

  it('scopes to one site behind the secret and echoes it; rejects a malformed scope', async () => {
    const res = await call(`?siteId=${SITE}`)
    expect(await res.json()).toMatchObject({ siteId: SITE })
    expect((vi.mocked(prisma.reservation.findMany).mock.calls[0]![0]!.where as any).siteId).toBe(SITE)
    expect((await call('?siteId=nope')).status).toBe(400)
  })

  it('approved sale → collected (finalized through the shared re-verify path)', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r1', paymentRef: 'viva_abc' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'complete' } as any)
    const body = await (await call()).json()
    expect(reverifyAndFinalizeReservation).toHaveBeenCalledWith('r1')
    expect(body).toMatchObject({ checked: 1, collected: 1, reverted: 0, undecided: 0, errors: 0 })
    expect(applyTransition).not.toHaveBeenCalled()
  })

  it('declined / aborted sale → the machine revert, bound to the verified ref', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r2', paymentRef: 'stripe_pi_xyz' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)
    const body = await (await call()).json()
    expect(applyTransition).toHaveBeenCalledWith('r2', 'pay.fail', { ref: 'stripe_pi_xyz' })
    expect(body).toMatchObject({ reverted: 1, collected: 0 })
  })

  it('a revert the machine refuses (stale ref / concurrent change) is counted, not an error', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r2', paymentRef: 'viva_old' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)
    vi.mocked(applyTransition).mockResolvedValue({ outcome: 'rejected', reason: 'stale ref' } as any)
    expect(await (await call()).json()).toMatchObject({ changed: 1, reverted: 0, errors: 0 })
  })

  it('UNDECIDED sale is left alone: no revert, no completion', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r3', paymentRef: 'viva_hang' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'pending' } as any)
    const body = await (await call()).json()
    expect(body).toMatchObject({ undecided: 1, collected: 0, reverted: 0 })
    expect(applyTransition).not.toHaveBeenCalled()
  })

  it('is idempotent: a second pass over an empty candidate set changes nothing', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValueOnce([{ id: 'r1', paymentRef: 'viva_abc' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'complete' } as any)
    await call()
    vi.mocked(reverifyAndFinalizeReservation).mockClear()
    const second = await (await call()).json()
    expect(second).toMatchObject({ checked: 0, collected: 0 })
    expect(reverifyAndFinalizeReservation).not.toHaveBeenCalled()
  })

  it('skips a ref the shared card-present predicate rejects, and survives one row throwing', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'bad', paymentRef: 'viva_' }, // prefix only: not a ref
      { id: 'boom', paymentRef: 'viva_1' },
      { id: 'ok', paymentRef: 'viva_2' },
    ] as any)
    vi.mocked(reverifyAndFinalizeReservation)
      .mockRejectedValueOnce(new Error('viva down'))
      .mockResolvedValueOnce({ settled: 'complete' } as any)
    const body = await (await call()).json()
    expect(body).toMatchObject({ checked: 2, errors: 1, collected: 1 })
  })
})

describe('collect-rollback sweep (founder 2026-12-17)', () => {
  it('runs sweepCollectRollbacks AFTER the card-present loop and returns its counts', async () => {
    vi.mocked(sweepCollectRollbacks).mockResolvedValueOnce({ checked: 3, rolledBack: 2, confirmed: 1, processing: 0, unsettled: 0, gone: 0, errors: 0 })
    const res = await call()
    expect(sweepCollectRollbacks).toHaveBeenCalledTimes(1)
    expect(vi.mocked(prisma.reservation.findMany).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sweepCollectRollbacks).mock.invocationCallOrder[0])
    expect(await res.json()).toMatchObject({ rollback: { checked: 3, rolledBack: 2, confirmed: 1 } })
  })

  it('passes the ?siteId= seam through', async () => {
    await call(`?siteId=${SITE}`)
    expect(vi.mocked(sweepCollectRollbacks).mock.calls[0]![0]).toEqual({ siteId: SITE })
  })

  it('does not sweep for an unauthenticated or malformed request', async () => {
    await call('', null)
    await call('?siteId=nope')
    expect(sweepCollectRollbacks).not.toHaveBeenCalled()
  })

  it('a failing sweep never fails the card-present loop: 200 with an error marker', async () => {
    vi.mocked(sweepCollectRollbacks).mockRejectedValueOnce(new Error('db down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ rollback: { error: 'rollback sweep failed' } })
    spy.mockRestore()
  })

  it('a rolled-back outcome from the card-present loop counts as reverted', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([{ id: 'r1', paymentRef: 'viva_abc' }] as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)
    vi.mocked(applyTransition).mockResolvedValue({ outcome: 'applied', data: { paymentStatus: 'rolled-back', rollback: 'deleted' } } as any)
    expect(await (await call()).json()).toMatchObject({ reverted: 1 })
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'complete' } as any)
  })
})
