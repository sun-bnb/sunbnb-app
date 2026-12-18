/**
 * Founder decision 2026-12-17: a disabled or removed sunbed carries no block — against real
 * Postgres and the REAL reservation machine (`staff.unblock`): seat disconnect for a subset,
 * row delete when no seat is left. Holds / comps / walk-ins are untouched.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { cleanDatabase, disconnectDatabase, prisma } from '@/app/test/setup'
import { createTestUser, createTestSite, createTestPairedUnit, createTestReservation } from '@/app/test/fixtures'

let mockUserId: string | null = null
vi.mock('@/app/auth', () => ({
  auth: vi.fn(async () => (mockUserId ? { user: { id: mockUserId } } : null)),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { setSeatsStatus } from './parcel-ops'
import { setItemStatusByGroup, syncChairsWithLayout } from './actions'
import { deleteInventoryItem, deleteInventoryItems, saveInventoryItemProperties } from '../inventory-actions'

beforeAll(async () => { await cleanDatabase() })
beforeEach(async () => { await cleanDatabase(); mockUserId = null })
afterAll(async () => { await cleanDatabase(); await disconnectDatabase() })

const SENTINEL_TO = new Date('2999-12-31T23:59:59.999Z')

async function seed() {
  const user = await createTestUser()
  mockUserId = user.id
  const site = await createTestSite(user.id, { layoutMode: 'geo' })
  const { itemA, itemB } = await createTestPairedUnit(user.id, site.id)
  return { user, site, a: itemA, b: itemB }
}

const block = (userId: string, siteId: string, itemIds: string[]) =>
  createTestReservation(userId, siteId, itemIds, {
    from: new Date(), to: SENTINEL_TO, status: 'paid-in-cash', operationalStatus: 'blocked', paymentAmount: 0,
  })

const blocksOf = (siteId: string) =>
  prisma.reservation.findMany({ where: { siteId, operationalStatus: 'blocked' }, include: { items: true } })

describe('disabling releases the block', () => {
  it('setSeatsStatus: one seat of a two-seat block leaves the partner blocked; disabling the other deletes the row', async () => {
    const { user, site, a, b } = await seed()
    await block(user.id, site.id, [a.id, b.id])

    await setSeatsStatus(site.id, [a.id], 'disabled')
    let blocks = await blocksOf(site.id)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.items.map((i) => i.id)).toEqual([b.id])

    await setSeatsStatus(site.id, [b.id], 'disabled')
    expect(await blocksOf(site.id)).toHaveLength(0)
    expect((await prisma.inventoryItem.findUnique({ where: { id: a.id } }))!.status).toBe('disabled')
  })

  it('both seats at once -> the block row is deleted', async () => {
    const { user, site, a, b } = await seed()
    await block(user.id, site.id, [a.id, b.id])
    await setSeatsStatus(site.id, [a.id, b.id], 'disabled')
    expect(await blocksOf(site.id)).toHaveLength(0)
  })

  it('saveInventoryItemProperties(status disabled) releases it', async () => {
    const { user, site, a } = await seed()
    await block(user.id, site.id, [a.id])
    await saveInventoryItemProperties(a.id, { status: 'disabled' })
    expect(await blocksOf(site.id)).toHaveLength(0)
  })

  it('setItemStatusByGroup (disable a whole parcel) releases every block in it', async () => {
    const user = await createTestUser()
    mockUserId = user.id
    const site = await createTestSite(user.id, { layoutMode: 'geo' })
    await syncChairsWithLayout(site.id, {
      group: 1, rows: 1, seatsPerRow: 3, baseLat: 36.7213, baseLng: -4.4214,
      horizontalGap: 1, verticalGap: 1.5, intraPairGap: 0.3, rotation: 0, pairSeats: false,
    } as never, 'create')
    const seats = await prisma.inventoryItem.findMany({ where: { siteId: site.id } })
    await block(user.id, site.id, [seats[0]!.id])
    await block(user.id, site.id, [seats[1]!.id])
    await setItemStatusByGroup(seats[0]!.itemGroupId!, 'disabled')
    expect(await blocksOf(site.id)).toHaveLength(0)
    expect(await prisma.inventoryItem.count({ where: { siteId: site.id, status: 'disabled' } })).toBe(3)
  })

  it('re-enabling does not restore a block', async () => {
    const { user, site, a } = await seed()
    await block(user.id, site.id, [a.id])
    await setSeatsStatus(site.id, [a.id], 'disabled')
    await setSeatsStatus(site.id, [a.id], 'active')
    expect(await blocksOf(site.id)).toHaveLength(0)
  })

  it('a comp and a walk-in on a disabled seat are left exactly as today (not released)', async () => {
    const { user, site, a, b } = await seed()
    const comp = await createTestReservation(user.id, site.id, [a.id], {
      status: 'paid-in-cash', operationalStatus: 'comp', isComp: true, paymentAmount: 0,
    })
    const walkin = await createTestReservation(user.id, site.id, [b.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', paymentAmount: 10,
    })
    await setSeatsStatus(site.id, [a.id, b.id], 'disabled')
    expect(await prisma.reservation.findUnique({ where: { id: comp.id } })).not.toBeNull()
    expect(await prisma.reservation.findUnique({ where: { id: walkin.id } })).not.toBeNull()
  })
})

describe('removing releases the block (no empty block row left behind)', () => {
  it('deleteInventoryItem', async () => {
    const { user, site, a } = await seed()
    await block(user.id, site.id, [a.id])
    await deleteInventoryItem(a.id)
    expect(await prisma.inventoryItem.findUnique({ where: { id: a.id } })).toBeNull()
    expect(await blocksOf(site.id)).toHaveLength(0)
  })

  it('deleteInventoryItems: a shared block loses only the deleted seat', async () => {
    const { user, site, a, b } = await seed()
    await block(user.id, site.id, [a.id, b.id])
    await deleteInventoryItems(site.id, [a.id])
    const blocks = await blocksOf(site.id)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.items.map((i) => i.id)).toEqual([b.id])
  })

  it('syncChairsWithLayout shrink removes blocked surplus seats and is no longer refused by the block', async () => {
    const user = await createTestUser()
    mockUserId = user.id
    const site = await createTestSite(user.id, { layoutMode: 'geo' })
    const cfg = (rows: number) => ({
      group: 1, rows, seatsPerRow: 4, baseLat: 36.7213, baseLng: -4.4214,
      horizontalGap: 1, verticalGap: 1.5, intraPairGap: 0.3, rotation: 0, pairSeats: false,
    }) as never
    await syncChairsWithLayout(site.id, cfg(2), 'create')
    const all = await prisma.inventoryItem.findMany({ where: { siteId: site.id }, orderBy: { number: 'asc' } })
    const last = all[all.length - 1]!
    await block(user.id, site.id, [last.id])

    await syncChairsWithLayout(site.id, cfg(1), 'rearrange')

    expect(await prisma.inventoryItem.count({ where: { siteId: site.id } })).toBe(4)
    expect(await blocksOf(site.id)).toHaveLength(0)
  })

  it('a non-block booking on a surplus seat still refuses the shrink (unchanged)', async () => {
    const user = await createTestUser()
    mockUserId = user.id
    const site = await createTestSite(user.id, { layoutMode: 'geo' })
    const cfg = (rows: number) => ({
      group: 1, rows, seatsPerRow: 4, baseLat: 36.7213, baseLng: -4.4214,
      horizontalGap: 1, verticalGap: 1.5, intraPairGap: 0.3, rotation: 0, pairSeats: false,
    }) as never
    await syncChairsWithLayout(site.id, cfg(2), 'create')
    const all = await prisma.inventoryItem.findMany({ where: { siteId: site.id }, orderBy: { number: 'asc' } })
    const last = all[all.length - 1]!
    await createTestReservation(user.id, site.id, [last.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', paymentAmount: 10,
      from: new Date(), to: new Date(Date.now() + 86_400_000),
    })
    const res = await syncChairsWithLayout(site.id, cfg(1), 'rearrange')
    expect(res).toMatchObject({ status: 'error' })
    expect(await prisma.inventoryItem.count({ where: { siteId: site.id } })).toBe(8)
  })
})

