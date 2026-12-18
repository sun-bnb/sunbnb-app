import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireSiteOwner: vi.fn().mockResolvedValue({ session: null, error: 'Not authenticated' }),
}))

vi.mock('@/lib/release-blocks', () => ({
  releaseBlocksForItems: vi.fn().mockResolvedValue({ released: 0, failed: 0 }),
}))

import {
  deleteInventoryItems,
  createInventoryItem,
  deleteInventoryItem,
  saveInventoryItemLocation,
  saveInventoryItemProperties,
  deleteItemsByGroup,
} from './inventory-actions'
import { auth } from '@/app/auth'
import { requireSiteOwner } from '@/lib/auth-helpers'
import prisma from '@repo/data/PrismaCient'
import { pruneEmptyUnits } from '@repo/data/unit'
import { recomputeSeatLabels } from '@repo/data/seat-label-db'
import { checkHamacaLimit } from '@repo/data/plan-gate'
import { releaseBlocksForItems } from '@/lib/release-blocks'

const mockAuth = vi.mocked(auth)
const mockRequireSiteOwner = vi.mocked(requireSiteOwner)
const OWNER_ID = 'owner-1'
const SITE_ID = 'site-1'
const OTHER_SITE_ID = 'site-other'

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
  mockRequireSiteOwner.mockResolvedValue({ session: null, error: 'Not authenticated' })
})

function authorizeOwner() {
  const session = { user: { id: OWNER_ID } }
  mockAuth.mockResolvedValue(session as any)
  mockRequireSiteOwner.mockResolvedValue({ session, error: null })
}

// ─── createInventoryItem ────────────────────────────────────────────────────

describe('createInventoryItem', () => {
  it('rejects unauthenticated user', async () => {
    const res = await createInventoryItem({ siteId: SITE_ID })
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
  })

  it('auto-increments item number from last existing item', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue({ number: 5 } as any)
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'unit-1' } as any)
    vi.mocked(prisma.inventoryItem.createMany).mockResolvedValue({ count: 2 } as any)
    vi.mocked(prisma.inventoryItem.findFirstOrThrow).mockResolvedValue({ id: 'item-new', number: 6 } as any)

    const res = await createInventoryItem({ siteId: SITE_ID })
    expect(res.status).toBe('ok')

    const rows = vi.mocked(prisma.inventoryItem.createMany).mock.calls[0]![0]!.data as any[]
    expect(rows[0].number).toBe(6)
    expect(rows[0].status).toBe('new')
    // No coordinates supplied → seats wait on the origin for the caller to place
    // them (the create-then-place flow the schematic editor still uses).
    expect(rows[0].locationLat).toBe('0')
    expect(rows[0].locationLng).toBe('0')
  })

  it('starts at 1 when no existing items', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue(null)
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'unit-1' } as any)
    vi.mocked(prisma.inventoryItem.createMany).mockResolvedValue({ count: 2 } as any)
    vi.mocked(prisma.inventoryItem.findFirstOrThrow).mockResolvedValue({ id: 'item-1' } as any)

    await createInventoryItem({ siteId: SITE_ID })
    const rows = vi.mocked(prisma.inventoryItem.createMany).mock.calls[0]![0]!.data as any[]
    expect(rows[0].number).toBe(1)
  })

  // Track 021 P2 (I1): a placed seat is never unitless. The unit is what a
  // device mounts to and what will carry the persisted label number, so it has
  // to exist from the moment the seat does — and in the SAME transaction, or a
  // seat could commit without one and nothing would repair it.
  it('mints a unit for the new seat and assigns it', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue(null)
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'unit-1' } as any)
    vi.mocked(prisma.inventoryItem.createMany).mockResolvedValue({ count: 2 } as any)
    vi.mocked(prisma.inventoryItem.findFirstOrThrow).mockResolvedValue({ id: 'item-1' } as any)

    await createInventoryItem({ siteId: SITE_ID })

    expect(vi.mocked(prisma.sunbedGroup.create)).toHaveBeenCalledWith({
      data: { siteId: SITE_ID },
    })
    // Founder decision: a hand-placed unit is a PAIR — two seats, ONE unit.
    const rows = vi.mocked(prisma.inventoryItem.createMany).mock.calls[0]![0]!.data as any[]
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.sunbedGroupId === 'unit-1')).toBe(true)
    expect(rows.map((r) => r.number)).toEqual([1, 2])
  })

  it('sets userId from session on created item', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue(null)
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'unit-1' } as any)
    vi.mocked(prisma.inventoryItem.createMany).mockResolvedValue({ count: 2 } as any)
    vi.mocked(prisma.inventoryItem.findFirstOrThrow).mockResolvedValue({ id: 'item-1' } as any)

    await createInventoryItem({ siteId: SITE_ID })
    const rows = vi.mocked(prisma.inventoryItem.createMany).mock.calls[0]![0]!.data as any[]
    expect(rows.every((r) => r.userId === OWNER_ID)).toBe(true)
    expect(rows.every((r) => r.siteId === SITE_ID)).toBe(true)
  })
})

// ─── deleteInventoryItem ────────────────────────────────────────────────────

describe('deleteInventoryItem', () => {
  it('rejects unauthenticated', async () => {
    const res = await deleteInventoryItem('item-1')
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })

  it('rejects non-owner', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'other-user' } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)

    const res = await deleteInventoryItem('item-1')
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })

  it('returns error when item does not exist', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    const res = await deleteInventoryItem('nonexistent')
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })

  it('deletes item when owner and clears any partner pairId first', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    // First call: ownership check; second call: sunbedGroupId pre-fetch
    vi.mocked(prisma.inventoryItem.findUnique)
      .mockResolvedValueOnce({ site: { userId: OWNER_ID } } as any)
      .mockResolvedValueOnce({ sunbedGroupId: null } as any)
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 0 } as any)
    vi.mocked(prisma.inventoryItem.delete).mockResolvedValue({} as any)

    const res = await deleteInventoryItem('item-1')
    expect(res.status).toBe('ok')
    // Delete runs inside a transaction that also clears any partner's pairId
    // pointing at this item — otherwise the FK constraint fails when a paired
    // sunbed is deleted.
    expect(vi.mocked(prisma.inventoryItem.updateMany)).toHaveBeenCalledWith({
      where: { pairId: 'item-1' },
      data: { pairId: null },
    })
    expect(vi.mocked(prisma.inventoryItem.delete)).toHaveBeenCalledWith({ where: { id: 'item-1' } })
  })

  it('removes the seat and prunes the unit only when it was the last member', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    const GROUP_ID = 'group-1'
    vi.mocked(prisma.inventoryItem.findUnique)
      .mockResolvedValueOnce({ site: { userId: OWNER_ID } } as any) // ownership
      .mockResolvedValueOnce({ sunbedGroupId: GROUP_ID } as any) // pre-fetch sunbedGroupId
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(prisma.inventoryItem.delete).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.count).mockResolvedValue(0) // group is now empty
    vi.mocked(prisma.sunbedGroup.delete).mockResolvedValue({} as any)

    const res = await deleteInventoryItem('item-1')
    expect(res.status).toBe('ok')

    // Track 021 P2: siblings must NOT be detached — deleting a bed is not
    // deleting the unit, and a detached survivor would violate I1.
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { sunbedGroupId: GROUP_ID } })
    )
    // Should delete the empty group
    expect(vi.mocked(prisma.sunbedGroup.delete)).toHaveBeenCalledWith({ where: { id: GROUP_ID } })
  })
})


// ─── deleteInventoryItems (bulk, track 020) ─────────────────────────────────

describe('deleteInventoryItems', () => {
  const setOwner = () =>
    mockRequireSiteOwner.mockResolvedValue({ session: { user: { id: OWNER_ID } }, error: null } as any)

  it('rejects when requireSiteOwner fails', async () => {
    mockRequireSiteOwner.mockResolvedValue({ session: null, error: 'Not authenticated' } as any)
    const res = await deleteInventoryItems(SITE_ID, ['i1'])
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('empty selection is an ok no-op — no queries, no label recompute', async () => {
    setOwner()
    const res = await deleteInventoryItems(SITE_ID, [])
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
    expect(vi.mocked(recomputeSeatLabels)).not.toHaveBeenCalled()
  })

  it('scopes the row lookup to the site — foreign ids cannot be deleted', async () => {
    setOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    const res = await deleteInventoryItems(SITE_ID, ['foreign-1'])
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.inventoryItem.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['foreign-1'] }, siteId: SITE_ID } })
    )
    expect(vi.mocked(prisma.inventoryItem.deleteMany)).not.toHaveBeenCalled()
    expect(vi.mocked(recomputeSeatLabels)).not.toHaveBeenCalled()
  })

  it('deletes the whole selection in ONE transaction with ONE label recompute (the per-seat regression)', async () => {
    setOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'i1', sunbedGroupId: 'g1' },
      { id: 'i2', sunbedGroupId: 'g1' },
      { id: 'i3', sunbedGroupId: null },
    ] as any)
    vi.mocked(prisma.$transaction).mockResolvedValueOnce([] as any)

    const res = await deleteInventoryItems(SITE_ID, ['i1', 'i2', 'i3'])
    expect(res).toEqual({ status: 'ok', deleted: 3 })

    expect(vi.mocked(prisma.$transaction)).toHaveBeenCalledTimes(1)
    // Track 021 P2: siblings stay in their unit — only the SELECTED beds go.
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalledWith({
      where: { sunbedGroupId: { in: ['g1'] } },
      data: { sunbedGroupId: null },
    })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).toHaveBeenCalledWith({
      where: { pairId: { in: ['i1', 'i2', 'i3'] } },
      data: { pairId: null },
    })
    expect(vi.mocked(prisma.inventoryItem.deleteMany)).toHaveBeenCalledWith({
      where: { id: { in: ['i1', 'i2', 'i3'] }, siteId: SITE_ID },
    })
    // Emptiness is decided by the shared prune, not by dissolving the unit.
    expect(vi.mocked(pruneEmptyUnits)).toHaveBeenCalledWith(SITE_ID, ['g1'])
    // The founder-reported slowness: N seats must NOT mean N site-wide recomputes.
    expect(vi.mocked(recomputeSeatLabels)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(recomputeSeatLabels)).toHaveBeenCalledWith(SITE_ID)
  })

  it('skips group statements entirely for ungrouped seats', async () => {
    setOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'i1', sunbedGroupId: null },
    ] as any)
    vi.mocked(prisma.$transaction).mockResolvedValueOnce([] as any)

    const res = await deleteInventoryItems(SITE_ID, ['i1'])
    expect(res).toEqual({ status: 'ok', deleted: 1 })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { sunbedGroupId: null } })
    )
    expect(vi.mocked(prisma.sunbedGroup.deleteMany)).not.toHaveBeenCalled()
  })
})


// ─── saveInventoryItemLocation ──────────────────────────────────────────────

describe('saveInventoryItemLocation', () => {
  it('rejects unauthenticated', async () => {
    const res = await saveInventoryItemLocation('item-1', { locationLat: '10', locationLng: '20' })
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })

  it('rejects non-owner', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'other' } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)

    const res = await saveInventoryItemLocation('item-1', { locationLat: '10', locationLng: '20' })
    expect(res.status).toBe('error')
  })

  it('updates location and sets status to active', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await saveInventoryItemLocation('item-1', { locationLat: '10.5', locationLng: '20.3' })
    expect(res.status).toBe('ok')

    const updateCall = vi.mocked(prisma.inventoryItem.update).mock.calls[0][0]
    expect(updateCall.data.status).toBe('active')
    expect(updateCall.data.locationLat).toBe('10.5')
    expect(updateCall.data.locationLng).toBe('20.3')
  })
})

// ─── saveInventoryItemProperties ────────────────────────────────────────────

describe('saveInventoryItemProperties', () => {
  it('rejects unauthenticated', async () => {
    const res = await saveInventoryItemProperties('item-1', { category: 'premium' })
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })

  it('rejects non-owner', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'other' } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)

    const res = await saveInventoryItemProperties('item-1', { category: 'premium' })
    expect(res.status).toBe('error')
  })

  it('updates properties without pair', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await saveInventoryItemProperties('item-1', {
      category: 'premium',
      price: 25,
      rotation: 45,
      number: 3,
      group: 1,
      label: 'A3',
      status: 'active',
    })
    expect(res.status).toBe('ok')

    const updateCall = vi.mocked(prisma.inventoryItem.update).mock.calls[0][0]
    expect(updateCall.data.category).toBe('premium')
    expect(updateCall.data.price).toBe(25)
    expect(updateCall.data.rotation).toBe(45)
    expect(updateCall.data.number).toBe(3)
    expect(updateCall.data.group).toBe(1)
    expect(updateCall.data.label).toBe('A3')
    expect(updateCall.data.status).toBe('active')
    expect(updateCall.data.pair).toBeUndefined()
  })

  // Track 021: the manual pair-two-seats path these covered is GONE — it was
  // unreachable (pairId is not projected to the client and no caller passed it),
  // and pairing is expressed by the SunbedGroup a seat is created into. Nothing
  // replaces them: a removed code path needs no test, and asserting the action
  // ignores a field it no longer accepts would not compile.

})



// ─── deleteItemsByGroup ─────────────────────────────────────────────────────

describe('deleteItemsByGroup', () => {
  it('rejects non-owner', async () => {
    const res = await deleteItemsByGroup(SITE_ID, 3)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
  })

  it('deletes all items in the group', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.deleteMany).mockResolvedValue({ count: 4 } as any)

    await deleteItemsByGroup(SITE_ID, 3)
    expect(vi.mocked(prisma.inventoryItem.deleteMany)).toHaveBeenCalledWith({
      where: { siteId: SITE_ID, group: 3 },
    })
  })

  // deleteItemsByGroup returns the standard { status: 'ok' } shape on success,
  // consistent with all other partner server actions.
  it('should return { status: "ok" } on success', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.deleteMany).mockResolvedValue({ count: 4 } as any)

    const res = await deleteItemsByGroup(SITE_ID, 3)
    expect(res.status).toBe('ok')
  })
})

// ─── founder 2026-12-17: a disabled or removed sunbed carries no block ──────

describe('block release on remove / disable', () => {
  const release = vi.mocked(releaseBlocksForItems)

  it('deleteInventoryItem releases the seat\'s block BEFORE deleting it', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique)
      .mockResolvedValueOnce({ siteId: SITE_ID, site: { userId: OWNER_ID } } as any)
      .mockResolvedValueOnce({ sunbedGroupId: null } as any)
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 0 } as any)
    vi.mocked(prisma.inventoryItem.delete).mockResolvedValue({} as any)
    await deleteInventoryItem('item-1')
    expect(release).toHaveBeenCalledWith(SITE_ID, ['item-1'])
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(prisma.$transaction).mock.invocationCallOrder[0])
  })

  it('deleteInventoryItems releases the blocks of exactly the in-site seats being deleted', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'a', sunbedGroupId: null }, { id: 'b', sunbedGroupId: null },
    ] as any)
    await deleteInventoryItems(SITE_ID, ['a', 'b', 'foreign'])
    expect(release).toHaveBeenCalledWith(SITE_ID, ['a', 'b'])
  })

  it('deleteInventoryItems with nothing in the site releases nothing', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([] as any)
    await deleteInventoryItems(SITE_ID, ['foreign'])
    expect(release).not.toHaveBeenCalled()
  })

  it('deleteItemsByGroup releases the blocks of every seat in the parcel', async () => {
    authorizeOwner()
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([{ sunbedGroupId: null }] as any)
      .mockResolvedValueOnce([{ id: 's1' }, { id: 's2' }] as any)
    vi.mocked(prisma.inventoryItem.deleteMany).mockResolvedValue({ count: 2 } as any)
    await deleteItemsByGroup(SITE_ID, 3)
    expect(release).toHaveBeenCalledWith(SITE_ID, ['s1', 's2'])
  })

  it.each(['disabled', 'pool'])('saveInventoryItemProperties -> %s releases the block', async (status) => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({ siteId: SITE_ID, site: { userId: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)
    await saveInventoryItemProperties('item-1', { status })
    expect(release).toHaveBeenCalledWith(SITE_ID, ['item-1'])
  })

  it.each([['active'], [undefined]])('saveInventoryItemProperties with status %s keeps the block (re-enabling restores nothing)', async (status) => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({ siteId: SITE_ID, site: { userId: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)
    await saveInventoryItemProperties('item-1', { category: 'premium', ...(status ? { status } : {}) })
    expect(release).not.toHaveBeenCalled()
  })

  it('a non-owner delete / disable releases nothing', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'other' } } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({ siteId: SITE_ID, site: { userId: OWNER_ID } } as any)
    await deleteInventoryItem('item-1')
    await saveInventoryItemProperties('item-1', { status: 'disabled' })
    expect(release).not.toHaveBeenCalled()
  })
})

// ─── CR-002 hamaca limit ────────────────────────────────────────────────────

describe('createInventoryItem — plan hamaca limit', () => {
  it('Gratis site at 100 hamacas cannot add a 101st: refused, nothing written', async () => {
    authorizeOwner()
    vi.mocked(checkHamacaLimit).mockResolvedValueOnce({ allowed: false, current: 100, limit: 100, adding: 2, tier: 'STARTER' })

    const res = await createInventoryItem({ siteId: SITE_ID })

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/100 hamacas/)
    expect(res.errors?.[0]).toMatch(/upgrade/i)
    expect(vi.mocked(checkHamacaLimit)).toHaveBeenCalledWith(SITE_ID, 2)
    expect(vi.mocked(prisma.inventoryItem.createMany)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.sunbedGroup.create)).not.toHaveBeenCalled()
  })

  it('Temporada site at 300 hamacas is refused too', async () => {
    authorizeOwner()
    vi.mocked(checkHamacaLimit).mockResolvedValueOnce({ allowed: false, current: 300, limit: 300, adding: 2, tier: 'PRO' })

    const res = await createInventoryItem({ siteId: SITE_ID })

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/300 hamacas/)
    expect(vi.mocked(prisma.inventoryItem.createMany)).not.toHaveBeenCalled()
  })

  it('an over-limit (150 on Gratis) site can still save properties and location without adding', async () => {
    authorizeOwner()
    vi.mocked(checkHamacaLimit).mockResolvedValue({ allowed: false, current: 150, limit: 100, adding: 1, tier: 'STARTER' })
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({ siteId: SITE_ID, site: { userId: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const a = await saveInventoryItemProperties('item-1', { price: 12 })
    const b = await saveInventoryItemLocation('item-1', { locationLat: '1', locationLng: '2' })

    expect(a.status).toBe('ok')
    expect(b.status).toBe('ok')
    expect(vi.mocked(checkHamacaLimit)).not.toHaveBeenCalled()
    vi.mocked(checkHamacaLimit).mockResolvedValue({ allowed: true, current: 0, limit: 100, adding: 0, tier: 'STARTER' })
  })
})
