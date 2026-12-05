/**
 * markDepositHeld is a compare-and-set and cleanupStalePendingDeposits closes the provider checkout
 * before deleting (track 036 M2 / M4). Prisma and the abandon step are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { tr, abandon } = vi.hoisted(() => ({
  tr: {
    updateMany: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  abandon: vi.fn(),
}))
vi.mock('@repo/data/PrismaCient', () => ({ default: { tableReservation: tr } }))

import { markDepositHeld, cleanupStalePendingDeposits } from './actions'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('markDepositHeld', () => {
  it('only transitions pending_payment + deposit pending (a canceled / confirmed booking is never revived)', async () => {
    tr.updateMany.mockResolvedValue({ count: 1 })
    const res = await markDepositHeld('td-1', 'tr_1')
    expect(tr.updateMany).toHaveBeenCalledWith({
      where: { id: 'td-1', status: 'pending_payment', depositStatus: 'pending' },
      data: { status: 'confirmed', depositStatus: 'held', paymentRef: 'tr_1' },
    })
    expect(res).toEqual({ status: 'ok', transitioned: true })
  })

  it('reports transitioned=false when the booking had left the flow (so no confirmation email)', async () => {
    tr.updateMany.mockResolvedValue({ count: 0 })
    expect(await markDepositHeld('td-1', 'tr_1')).toEqual({ status: 'ok', transitioned: false })
  })
})

describe('cleanupStalePendingDeposits', () => {
  it('deletes only deletable holds, returns paid ones for confirmation, skips unknown', async () => {
    tr.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    abandon.mockResolvedValue({
      a: { verdict: 'deletable' },
      b: { verdict: 'paid', paidRef: 'tr_b' },
      c: { verdict: 'unknown' },
    })
    tr.deleteMany.mockResolvedValue({ count: 1 })

    const out = await cleanupStalePendingDeposits(20, abandon)

    expect(abandon).toHaveBeenCalledWith(['a', 'b', 'c'])
    expect(tr.deleteMany).toHaveBeenCalledTimes(1)
    expect(tr.deleteMany.mock.calls[0]![0].where.id).toEqual({ in: ['a'] })
    expect(out).toEqual({ removed: 1, paid: [{ id: 'b', ref: 'tr_b' }], skipped: 1 })
  })

  it('the delete re-asserts the hold state (a payment confirming mid-run saves the row)', async () => {
    tr.findMany.mockResolvedValue([{ id: 'a' }])
    abandon.mockResolvedValue({ a: { verdict: 'deletable' } })
    tr.deleteMany.mockResolvedValue({ count: 0 })
    await cleanupStalePendingDeposits(20, abandon)
    expect(tr.deleteMany.mock.calls[0]![0].where).toMatchObject({ status: 'pending_payment', depositStatus: 'pending' })
  })

  it('only looks at holds older than the cutoff and does nothing when none are stale', async () => {
    tr.findMany.mockResolvedValue([])
    const out = await cleanupStalePendingDeposits(20, abandon)
    expect(tr.findMany.mock.calls[0]![0].where.createdAt.lt).toBeInstanceOf(Date)
    expect(abandon).not.toHaveBeenCalled()
    expect(tr.deleteMany).not.toHaveBeenCalled()
    expect(out).toEqual({ removed: 0, paid: [], skipped: 0 })
  })

  it('a hold with no verdict is never deleted', async () => {
    tr.findMany.mockResolvedValue([{ id: 'x' }])
    abandon.mockResolvedValue({})
    const out = await cleanupStalePendingDeposits(20, abandon)
    expect(tr.deleteMany).not.toHaveBeenCalled()
    expect(out.skipped).toBe(1)
  })
})
