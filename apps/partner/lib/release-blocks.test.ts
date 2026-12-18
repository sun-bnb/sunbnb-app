import { describe, it, expect, vi, beforeEach } from 'vitest'
import { releaseBlocksForItems } from './release-blocks'
import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'

const findMany = vi.mocked(prisma.reservation.findMany)
const apply = vi.mocked(applyTransition)
const SITE = 'site-1'

const APPLIED = { outcome: 'applied', transition: {}, state: {} } as never

beforeEach(() => {
  vi.clearAllMocks()
  apply.mockResolvedValue(APPLIED)
})

describe('releaseBlocksForItems', () => {
  it('finds only BLOCK reservations (operationalStatus blocked) of the site on those seats, on any date', async () => {
    findMany.mockResolvedValue([] as never)
    await releaseBlocksForItems(SITE, ['a', 'b', 'a'])
    expect(findMany.mock.calls[0]![0]).toMatchObject({
      where: { siteId: SITE, operationalStatus: 'blocked', items: { some: { id: { in: ['a', 'b'] } } } },
    })
    // No date window: a stale / sentinel block must go too.
    expect(JSON.stringify(findMany.mock.calls[0]![0])).not.toMatch(/"(from|to)"/)
  })

  it('goes through the machine with staff.unblock and ONLY the seats being removed (subset -> seatDisconnect)', async () => {
    findMany.mockResolvedValue([{ id: 'blk1', items: [{ id: 'a' }, { id: 'partner-seat' }] }] as never)
    const res = await releaseBlocksForItems(SITE, ['a'])
    expect(apply).toHaveBeenCalledWith('blk1', 'staff.unblock', { itemIds: ['a'] })
    expect(res).toEqual({ released: 1, failed: 0 })
  })

  it('a block whose every seat is removed gets all its seats (whole -> deleteRow)', async () => {
    findMany.mockResolvedValue([{ id: 'blk1', items: [{ id: 'a' }, { id: 'b' }] }] as never)
    await releaseBlocksForItems(SITE, ['a', 'b', 'c'])
    expect(apply).toHaveBeenCalledWith('blk1', 'staff.unblock', { itemIds: ['a', 'b'] })
  })

  it('handles several blocks, each with its own removed seats', async () => {
    findMany.mockResolvedValue([
      { id: 'blk1', items: [{ id: 'a' }] },
      { id: 'blk2', items: [{ id: 'b' }, { id: 'x' }] },
    ] as never)
    const res = await releaseBlocksForItems(SITE, ['a', 'b'])
    expect(apply.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      ['blk1', { itemIds: ['a'] }],
      ['blk2', { itemIds: ['b'] }],
    ])
    expect(res.released).toBe(2)
  })

  it('no seats -> no query, no machine call', async () => {
    expect(await releaseBlocksForItems(SITE, [])).toEqual({ released: 0, failed: 0 })
    expect(findMany).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
  })

  it('no block on those seats -> no machine call (holds, comps, walk-ins and bookings are never touched)', async () => {
    findMany.mockResolvedValue([] as never)
    expect(await releaseBlocksForItems(SITE, ['a'])).toEqual({ released: 0, failed: 0 })
    expect(apply).not.toHaveBeenCalled()
  })

  it('a machine refusal or throw is counted and logged, never thrown, and later blocks are still released', async () => {
    findMany.mockResolvedValue([
      { id: 'blk1', items: [{ id: 'a' }] },
      { id: 'blk2', items: [{ id: 'b' }] },
      { id: 'blk3', items: [{ id: 'c' }] },
    ] as never)
    apply
      .mockResolvedValueOnce({ outcome: 'rejected', state: {}, event: 'staff.unblock', reason: 'x' } as never)
      .mockRejectedValueOnce(new Error('db down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await releaseBlocksForItems(SITE, ['a', 'b', 'c'])
    expect(res).toEqual({ released: 1, failed: 2 })
    expect(apply).toHaveBeenCalledTimes(3)
    spy.mockRestore()
  })
})
