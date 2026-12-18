import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireSiteOwner: vi.fn().mockResolvedValue({ session: null, error: 'Not authenticated' }),
}))

vi.mock('@repo/data/seat-label-db', () => ({
  recomputeSeatLabels: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/release-blocks', () => ({
  releaseBlocksForItems: vi.fn().mockResolvedValue({ released: 0, failed: 0 }),
}))

import {
  moveItems,
  moveParcel,
  rotateSelection,
  reverseParcelNumbering,
  reverseParcelOrientation,
  adjustItemSpacing,
  syncChairsWithLayout,
  setItemStatusByGroup,
  getItemGroup,
  assignItemsToGroup,
  removeItemsFromGroup,
} from './actions'
import { requireSiteOwner } from '@/lib/auth-helpers'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { releaseBlocksForItems } from '@/lib/release-blocks'
import { revalidatePath } from 'next/cache'
import { recomputeSeatLabels } from '@repo/data/seat-label-db'
import { checkHamacaLimit } from '@repo/data/plan-gate'

const mockRequireSiteOwner = vi.mocked(requireSiteOwner)
const mockAuth = vi.mocked(auth)
const SITE_ID = 'site-1'
const OWNER_ID = 'owner-1'
const OTHER_ID = 'other-2'

beforeEach(() => {
  vi.clearAllMocks()
  // IMPORTANT: clearAllMocks clears call history but NOT implementations —
  // reset both auth and requireSiteOwner explicitly to prevent leaks.
  mockAuth.mockResolvedValue(null)
  mockRequireSiteOwner.mockResolvedValue({
    session: { user: { id: 'owner-1' } },
    error: null,
  })
})

function setLayoutMode(mode: 'geo' | 'schematic') {
  vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: mode } as any)
}

/**
 * Find the batched rearrange UPDATE (track 020: one unnest() statement replaced
 * the per-seat Promise.all) and return its parallel lat/lng arrays.
 */
function rearrangeCoordArrays(): { lats: number[]; lngs: number[] } {
  const calls = vi.mocked(prisma.$executeRaw).mock.calls
  for (let n = 0; n < calls.length; n++) {
    const { sql, values } = rawCall(n)
    if (!sql.includes('unnest') || !sql.includes('location_lat')) continue
    const arrays = values.filter((v): v is unknown[] => Array.isArray(v))
    // Template order: ids, lats, lngs, rotations, numbers, groups.
    const lats = (arrays[1] ?? []).map((v) => parseFloat(String(v)))
    const lngs = (arrays[2] ?? []).map((v) => parseFloat(String(v)))
    return { lats, lngs }
  }
  throw new Error('no batched rearrange $executeRaw call found')
}

/** Reassemble a tagged-template $executeRaw call into inspectable SQL + values. */
function rawCall(n = 0): { sql: string; values: unknown[] } {
  const call = vi.mocked(prisma.$executeRaw).mock.calls[n]
  if (!call) throw new Error(`no $executeRaw call #${n}`)
  const [strings, ...values] = call as unknown as [TemplateStringsArray, ...unknown[]]
  return { sql: strings.join('¤'), values }
}

// ─── moveItems schematic branch ────────────────────────────────────────────

describe('moveItems (schematic mode)', () => {
  // Track 020 P4: moveItems is now ONE set-based UPDATE (raw SQL) instead of a
  // read + one UPDATE per item. Unit tests assert the statement's contract —
  // target columns, pool exclusion, the selection scope, and the deltas as
  // bind values; coordinate arithmetic is proven by the integration tests,
  // which execute the real SQL.
  it('issues one set-based UPDATE on schematic columns with the deltas as bind values', async () => {
    setLayoutMode('schematic')
    // the post-move group-anchor detection reads metadata
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    // deltaLat=2 (north units), deltaLng=3 (east units) for schematic
    const res = await moveItems(SITE_ID, ['i1', 'i2'], 2, 3)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.$executeRaw)).toHaveBeenCalledTimes(1)
    const { sql, values } = rawCall()
    expect(sql).toContain('schematic_x')
    expect(sql).toContain('schematic_y')
    expect(sql).toContain("status <> 'pool'")
    expect(values).toEqual(expect.arrayContaining([3, 2, ['i1', 'i2'], SITE_ID]))
    // No per-item updates remain.
    expect(vi.mocked(prisma.inventoryItem.update)).not.toHaveBeenCalled()
  })

  it('returns ok with empty itemIds', async () => {
    const res = await moveItems(SITE_ID, [], 1, 1)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.$executeRaw)).not.toHaveBeenCalled()
  })

  it('rejects a non-finite delta before touching the DB', async () => {
    const res = await moveItems(SITE_ID, ['i1'], Number.NaN, 1)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.$executeRaw)).not.toHaveBeenCalled()
  })
})

// ─── moveParcel schematic branch ───────────────────────────────────────────

describe('moveParcel (schematic mode)', () => {
  // Track 020 P4: seats + anchor now move in ONE transaction of two set-based
  // statements — a 60-seat drag was 60 UPDATEs with NO transaction (a partial
  // failure silently half-moved the parcel). Arithmetic is integration-tested.
  // Track 020 drag-jump fix: moveParcel takes an ABSOLUTE target and computes
  // the delta server-side from the authoritative base row (dragged seat when
  // anchorItemId is given, else the ItemGroup anchor) — a stale client base
  // can no longer compound across rapid consecutive drags.
  it('moves seats and ItemGroup anchor atomically, delta computed from the DB base row', async () => {
    setLayoutMode('schematic')
    // ItemGroup anchor currently at (schematicX 3, schematicY 5); target (9, 7)
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { location_lat: '0', location_lng: '0', schematic_x: 3, schematic_y: 5 },
    ] as any)

    const res = await moveParcel(SITE_ID, 1, 7, 9) // targetY=7, targetX=9
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.$transaction)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(prisma.$executeRaw)).toHaveBeenCalledTimes(2)
    const seats = rawCall(0)
    expect(seats.sql).toContain('"InventoryItem"')
    expect(seats.sql).toContain("status <> 'pool'")
    // delta = target − base: dX = 9−3 = 6, dY = 7−5 = 2 (bind order: dX, dY)
    expect(seats.values.slice(0, 2)).toEqual([6, 2])
    const anchor = rawCall(1)
    expect(anchor.sql).toContain('"ItemGroup"')
    expect(anchor.sql).toContain('item_group_id')
    // No per-item updates remain.
    expect(vi.mocked(prisma.inventoryItem.update)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.itemGroup.update)).not.toHaveBeenCalled()
  })

  it('uses the dragged seat as the base when anchorItemId is provided', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { location_lat: '36.7200', location_lng: '-4.4200', schematic_x: null, schematic_y: null },
    ] as any)

    const res = await moveParcel(SITE_ID, 1, 36.7210, -4.4190, 'seat-1')
    expect(res.status).toBe('ok')

    // Base read is a locked (FOR UPDATE) raw select scoped to the dragged
    // seat, excluding pool sentinels.
    const baseCall = vi.mocked(prisma.$queryRaw).mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]]
    const baseSql = baseCall[0].join('¤')
    expect(baseSql).toContain('FOR UPDATE')
    expect(baseSql).toContain("status <> 'pool'")
    expect(baseCall.slice(1)).toEqual(expect.arrayContaining(['seat-1', SITE_ID, 1]))
    const seats = rawCall(0)
    expect(seats.values[0]).toBeCloseTo(0.001, 10)  // deltaLat
    expect(seats.values[1]).toBeCloseTo(0.001, 10)  // deltaLng
  })

  it('errors when no base row exists (unknown parcel), without writing', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.$queryRaw).mockResolvedValue([] as any)
    const res = await moveParcel(SITE_ID, 99, 36.72, -4.42)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.$executeRaw)).not.toHaveBeenCalled()
  })

  it('rejects a non-finite target before touching the DB', async () => {
    const res = await moveParcel(SITE_ID, 1, 1, Number.POSITIVE_INFINITY)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.$executeRaw)).not.toHaveBeenCalled()
  })
})

// ─── moveItems geo branch (regression) ────────────────────────────────────

describe('moveItems (geo mode)', () => {
  it('issues one set-based UPDATE with cast arithmetic on the String coord columns', async () => {
    setLayoutMode('geo')
    // the post-move group-anchor detection reads metadata
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    const res = await moveItems(SITE_ID, ['i1'], 0.001, 0.002)
    expect(res.status).toBe('ok')

    const { sql, values } = rawCall()
    expect(sql).toContain('location_lat')
    expect(sql).toContain('::float8')
    expect(sql).toContain("status <> 'pool'")
    expect(values).toEqual(expect.arrayContaining([0.001, 0.002, ['i1'], SITE_ID]))
  })
})

// ─── rotateSelection schematic branch ─────────────────────────────────────

describe('rotateSelection (schematic mode)', () => {
  it('rotates two items 90° around their centroid in meters', async () => {
    setLayoutMode('schematic')
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'i1', locationLat: '0', locationLng: '0', schematicX: 0, schematicY: 0, rotation: 0 },
        { id: 'i2', locationLat: '0', locationLng: '0', schematicX: 2, schematicY: 0, rotation: 0 },
      ] as any)
      .mockResolvedValueOnce([{ itemGroupId: null }, { itemGroupId: null }] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await rotateSelection(SITE_ID, ['i1', 'i2'], 90)
    expect(res.status).toBe('ok')

    const calls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(calls).toHaveLength(2)

    const d1 = calls[0][0].data as any
    const d2 = calls[1][0].data as any
    // Centroid: (1, 0). After 90° rotation around (1,0):
    //   (0,0) -> (1, -1),  (2,0) -> (1, 1)  — using the function's convention.
    expect(d1.rotation).toBe(90)
    expect(d2.rotation).toBe(90)
    expect(Math.round(d1.schematicX)).toBe(1)
    expect(Math.round(d2.schematicX)).toBe(1)
    // Y values must differ (items orbited)
    expect(Math.round(d1.schematicY)).not.toBe(Math.round(d2.schematicY))
  })
})

// ─── reverseParcelNumbering ────────────────────────────────────────────────

describe('reverseParcelNumbering', () => {
  it('rejects unauthenticated callers', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const res = await reverseParcelNumbering(SITE_ID, 1)
    expect(res).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('returns ok with no items (empty parcel)', async () => {
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([] as any)
    const res = await reverseParcelNumbering(SITE_ID, 1)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.$transaction)).not.toHaveBeenCalled()
  })

  it('reverses seat numbers in a single-row parcel without moving beds', async () => {
    // Group 1, row 1 has 3 seats: numbers 10101, 10102, 10103
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'a', number: 10101 },
      { id: 'b', number: 10102 },
      { id: 'c', number: 10103 },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await reverseParcelNumbering(SITE_ID, 1)
    expect(res.status).toBe('ok')

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(updateCalls).toHaveLength(3)

    // Build a map of id -> new number from the update calls
    const result = new Map(updateCalls.map(c => [c[0].where.id, (c[0].data as any).number]))
    // Reversal: seat 1→3, 2→2, 3→1 (suffix swapped)
    expect(result.get('a')).toBe(10103)
    expect(result.get('b')).toBe(10102)
    expect(result.get('c')).toBe(10101)
  })

  it('reverses each row independently in a multi-row parcel', async () => {
    // Group 1, row 1: seats 10101, 10102; row 2: seats 10201, 10202
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'r1s1', number: 10101 },
      { id: 'r1s2', number: 10102 },
      { id: 'r2s1', number: 10201 },
      { id: 'r2s2', number: 10202 },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await reverseParcelNumbering(SITE_ID, 1)
    expect(res.status).toBe('ok')

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(updateCalls).toHaveLength(4)

    const result = new Map(updateCalls.map(c => [c[0].where.id, (c[0].data as any).number]))
    // Row 1 reversed: r1s1 gets seat 02, r1s2 gets seat 01
    expect(result.get('r1s1')).toBe(10102)
    expect(result.get('r1s2')).toBe(10101)
    // Row 2 reversed independently: r2s1 gets seat 02, r2s2 gets seat 01
    expect(result.get('r2s1')).toBe(10202)
    expect(result.get('r2s2')).toBe(10201)
  })

  it('preserves coordinates and rotation — only number changes', async () => {
    // Confirm the update data only contains `number` — no lat/lng, schematic
    // coords, or rotation are written.
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'x', number: 10101 },
      { id: 'y', number: 10102 },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await reverseParcelNumbering(SITE_ID, 1)

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    for (const call of updateCalls) {
      const data = call[0].data as Record<string, unknown>
      // Only `number` should be written — no lat/lng, schematic coords, or rotation
      expect(Object.keys(data)).toEqual(['number'])
    }
  })
})

// ─── reverseParcelOrientation ──────────────────────────────────────────────

describe('reverseParcelOrientation', () => {
  it('rejects unauthenticated callers', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const res = await reverseParcelOrientation(SITE_ID, 1)
    expect(res).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('returns ok with no items (empty parcel)', async () => {
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([] as any)
    const res = await reverseParcelOrientation(SITE_ID, 1)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.$transaction)).not.toHaveBeenCalled()
  })

  it('adds 180° to each seat, normalised into [0, 360)', async () => {
    // 0 → 180, 90 → 270, 270 → 90 (wraps), 180 → 0 (wraps)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'a', rotation: 0 },
      { id: 'b', rotation: 90 },
      { id: 'c', rotation: 270 },
      { id: 'd', rotation: 180 },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await reverseParcelOrientation(SITE_ID, 1)
    expect(res.status).toBe('ok')

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    const result = new Map(updateCalls.map(c => [c[0].where.id, (c[0].data as any).rotation]))
    expect(result.get('a')).toBe(180)
    expect(result.get('b')).toBe(270)
    expect(result.get('c')).toBe(90)
    expect(result.get('d')).toBe(0)
  })

  it('treats a null rotation as 0 → 180', async () => {
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'a', rotation: null },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await reverseParcelOrientation(SITE_ID, 1)

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect((updateCalls[0]![0].data as any).rotation).toBe(180)
  })

  it('writes only rotation — coordinates and number untouched', async () => {
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([
      { id: 'x', rotation: 45 },
    ] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await reverseParcelOrientation(SITE_ID, 1)

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    for (const call of updateCalls) {
      expect(Object.keys(call[0].data as Record<string, unknown>)).toEqual(['rotation'])
    }
  })
})

// ─── adjustItemSpacing ─────────────────────────────────────────────────────────
//
// BUG REPORT: adjustItemSpacing has no guard against factor <= 0.
// - factor=0 collapses ALL items onto the centroid (all offsets multiplied by 0).
// - factor<0 mirrors items across the centroid axis (inverts layout).
// Neither is a meaningful spacing operation; both corrupt item coordinates in
// ways that are not reversible by the user (they cannot "undo" to pre-collapse).
// The tests below are RED because the source does not reject these inputs.

describe('adjustItemSpacing — factor guard (non-positive factor rejected before any DB read)', () => {
  it('factor=0 is rejected with an error containing "factor"', async () => {
    // factor=0 would collapse all items onto the centroid — coordinates
    // cannot be recovered. Guard fires before requireSiteOwner / DB reads,
    // so no DB mocks are needed here.
    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', 0)
    expect(result).toEqual({ status: 'error', errors: [expect.stringContaining('factor')] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('factor < 0 (negative) is rejected with an error containing "factor"', async () => {
    // factor<0 mirrors items across the centroid axis — same irreversible corruption.
    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', -1)
    expect(result).toEqual({ status: 'error', errors: [expect.stringContaining('factor')] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })
})

describe('adjustItemSpacing — auth rejection', () => {
  it('returns error when not authenticated', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', 1.5)
    expect(result).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('returns error when not the site owner', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authorized' } as any)
    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', 1.5)
    expect(result).toEqual({ status: 'error', errors: ['Not authorized'] })
  })
})

describe('adjustItemSpacing — happy path (schematic, factor > 0)', () => {
  it('returns ok with fewer than 2 itemIds without touching DB', async () => {
    const result = await adjustItemSpacing(SITE_ID, ['only-one'], 'horizontal', 2)
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('returns ok with empty itemIds without touching DB', async () => {
    const result = await adjustItemSpacing(SITE_ID, [], 'horizontal', 2)
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('spreads items horizontally when factor > 1 (schematic, zero rotation)', async () => {
    // Two items at x=0 and x=4, centroid at x=2, rotation=0.
    // axis=horizontal, factor=2:
    //   i1 offset from centroid: dX=-2, after factor: dX=-4 → newX = 2 + (-4) = -2
    //   i2 offset from centroid: dX=+2, after factor: dX=+4 → newX = 2 + 4 = 6
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'schematic' } as any)
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'i1', locationLat: '0', locationLng: '0', schematicX: 0, schematicY: 0, rotation: 0 },
        { id: 'i2', locationLat: '0', locationLng: '0', schematicX: 4, schematicY: 0, rotation: 0 },
      ] as any)
      .mockResolvedValueOnce([{ itemGroupId: null }, { itemGroupId: null }] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', 2)
    expect(result).toEqual({ status: 'ok' })

    const calls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(calls).toHaveLength(2)

    // i1: centroid x=2, offset x=-2, factor=2 → new offset=-4, newX=-2
    const d1 = calls[0][0].data as any
    expect(d1.schematicX).toBeCloseTo(-2, 5)
    // Y axis is untouched (vertical axis not scaled)
    expect(d1.schematicY).toBeCloseTo(0, 5)

    // i2: centroid x=2, offset x=+2, factor=2 → new offset=+4, newX=6
    const d2 = calls[1][0].data as any
    expect(d2.schematicX).toBeCloseTo(6, 5)
    expect(d2.schematicY).toBeCloseTo(0, 5)
  })

  it('squeezes items vertically when factor < 1 (schematic, zero rotation)', async () => {
    // Two items at y=0 and y=6, centroid at y=3, rotation=0.
    // axis=vertical, factor=0.5:
    //   i1 offset from centroid: dY=-3, after factor: dY=-1.5 → newY = 3 + (-1.5) = 1.5
    //   i2 offset from centroid: dY=+3, after factor: dY=+1.5 → newY = 3 + 1.5 = 4.5
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'schematic' } as any)
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'i1', locationLat: '0', locationLng: '0', schematicX: 0, schematicY: 0, rotation: 0 },
        { id: 'i2', locationLat: '0', locationLng: '0', schematicX: 0, schematicY: 6, rotation: 0 },
      ] as any)
      .mockResolvedValueOnce([{ itemGroupId: null }, { itemGroupId: null }] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const result = await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'vertical', 0.5)
    expect(result).toEqual({ status: 'ok' })

    const calls = vi.mocked(prisma.inventoryItem.update).mock.calls
    const d1 = calls[0][0].data as any
    const d2 = calls[1][0].data as any
    expect(d1.schematicY).toBeCloseTo(1.5, 5)
    expect(d2.schematicY).toBeCloseTo(4.5, 5)
  })
})

// ─── syncChairsWithLayout ──────────────────────────────────────────────────────
//
// BUG REPORT 1: syncChairsWithLayout has no input validation for ChairConfig.
// - Negative price flows directly to the DB without rejection.
// - rows=0 or seatsPerRow=0 generates 0 items (silent no-op instead of error).
// - Negative gap values flow to generateChairGrid unchecked.
//
// BUG REPORT 2: syncChairsWithLayout does NOT call revalidatePath() after
// mutating the DB. The site context will not refresh in the UI after a create
// or rearrange. Other mutating actions (e.g. deleteItemsByGroup) do call
// revalidatePath; the omission here is inconsistent.

describe('syncChairsWithLayout — auth rejection', () => {
  it('returns error when not authenticated', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const result = await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 1, seatsPerRow: 2, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: 25, category: 'sunbed', pairSeats: false },
      'create',
    )
    expect(result).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.itemGroup.create)).not.toHaveBeenCalled()
  })
})

describe('syncChairsWithLayout — ChairConfig validation (BUG: unvalidated inputs)', () => {
  it('negative price should be rejected but currently flows to the DB (BUG)', async () => {
    // Price is stored on the DB item without any validation in the action.
    // This test will be RED until a price >= 0 guard is added to syncChairsWithLayout.
    mockRequireSiteOwner.mockResolvedValue({ session: { user: { id: OWNER_ID } }, error: null } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(prisma.itemGroup.create).mockResolvedValue({ id: 'g-1' } as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    const result = await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 1, seatsPerRow: 1, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: -10, category: 'sunbed', pairSeats: false },
      'create',
    )

    // BUG: source does not guard against negative price — it returns undefined
    // (no explicit return on the create branch) and writes price=-10 to the DB.
    // When the guard is added this should return an error instead.
    expect(result).toEqual({ status: 'error', errors: [expect.stringMatching(/price/i)] })
  })

  it('rows=0 should be rejected but currently silently creates an empty group (BUG)', async () => {
    mockRequireSiteOwner.mockResolvedValue({ session: { user: { id: OWNER_ID } }, error: null } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(prisma.itemGroup.create).mockResolvedValue({ id: 'g-1' } as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    const result = await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 0, seatsPerRow: 2, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: 25, category: 'sunbed', pairSeats: false },
      'create',
    )

    // BUG: rows=0 generates 0 items; the action still calls itemGroup.create
    // and returns undefined without reporting an error.
    expect(result).toEqual({ status: 'error', errors: [expect.stringMatching(/rows/i)] })
  })

  it('seatsPerRow=0 should be rejected but currently silently creates an empty group (BUG)', async () => {
    mockRequireSiteOwner.mockResolvedValue({ session: { user: { id: OWNER_ID } }, error: null } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(prisma.itemGroup.create).mockResolvedValue({ id: 'g-1' } as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    const result = await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 2, seatsPerRow: 0, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: 25, category: 'sunbed', pairSeats: false },
      'create',
    )

    // BUG: same as rows=0 — silently creates empty group.
    expect(result).toEqual({ status: 'error', errors: [expect.stringMatching(/seats/i)] })
  })
})

describe('syncChairsWithLayout — calls revalidatePath after mutation', () => {
  it('calls revalidatePath after create so the site context refreshes', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(prisma.itemGroup.create).mockResolvedValue({ id: 'g-1' } as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 1, seatsPerRow: 1, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: 25, category: 'sunbed', pairSeats: false },
      'create',
    )

    expect(vi.mocked(revalidatePath)).toHaveBeenCalled()
  })
})

describe('syncChairsWithLayout — happy path (geo mode, create)', () => {
  it('creates an itemGroup and inventory items for each generated chair', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(prisma.itemGroup.create).mockResolvedValue({ id: 'g-1' } as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)
    // assignChairPairings calls findMany for the group items
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    const result = await syncChairsWithLayout(
      SITE_ID,
      { group: 1, rows: 1, seatsPerRow: 2, baseLat: 60.1, baseLng: 24.9,
        horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
        price: 25, category: 'sunbed', pairSeats: false },
      'create',
    )

    // syncChairsWithLayout does not have an explicit return on the create branch;
    // it returns undefined (void). The important check is that the DB writes ran.
    expect(vi.mocked(prisma.itemGroup.create)).toHaveBeenCalledOnce()
    // rows=1, seatsPerRow=2 → 2 chairs, in ONE createMany (track 020 P4 —
    // creating a parcel was one INSERT per seat)
    expect(vi.mocked(prisma.inventoryItem.createMany)).toHaveBeenCalledOnce()
    const rows = vi.mocked(prisma.inventoryItem.createMany).mock.calls[0]![0]!.data as any[]
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.siteId).toBe(SITE_ID)
      expect(row.price).toBe(25)
    }
    // The action returns undefined on the happy path (no explicit return)
    expect(result).toBeUndefined()
  })
})

// ─── rotateSelection — additional coverage beyond existing tests ───────────────

describe('rotateSelection — auth rejection', () => {
  it('returns error when not authenticated', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const result = await rotateSelection(SITE_ID, ['i1'], 90)
    expect(result).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })
})

describe('rotateSelection — early-return paths', () => {
  it('returns ok immediately when itemIds is empty (no DB access)', async () => {
    const result = await rotateSelection(SITE_ID, [], 90)
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.site.findUnique)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.inventoryItem.findMany)).not.toHaveBeenCalled()
  })

  it('returns ok when DB finds no items matching the provided ids (empty result)', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'schematic' } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([] as any)

    const result = await rotateSelection(SITE_ID, ['nonexistent'], 45)
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.$transaction)).not.toHaveBeenCalled()
  })
})

describe('rotateSelection — geometry correctness (schematic, 90°)', () => {
  it('rotates a single item in place: only rotation angle changes, position unchanged', async () => {
    // Single-item selection: no orbit (position invariant), only rotation angle updated.
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'schematic' } as any)
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'solo', locationLat: '0', locationLng: '0', schematicX: 5, schematicY: 3, rotation: 30 },
      ] as any)
      .mockResolvedValueOnce([{ itemGroupId: null }] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const result = await rotateSelection(SITE_ID, ['solo'], 45)
    expect(result).toEqual({ status: 'ok' })

    const calls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(calls).toHaveLength(1)
    const data = calls[0][0].data as any
    // Position is unchanged for a single-item selection (no orbit)
    expect(data.schematicX).toBeCloseTo(5, 5)
    expect(data.schematicY).toBeCloseTo(3, 5)
    // Rotation angle accumulates: 30 + 45 = 75
    expect(data.rotation).toBe(75)
  })

  it('two items at (0,0) and (2,0) rotate 90° around centroid (1,0) — exact coordinates', async () => {
    // In schematic mode (Y-down SVG) the action negates deltaDegrees for the
    // orbit matrix so that CW visual rotation matches each seat's own CW tilt.
    // With deltaDegrees=90 in schematic → rad = -90° = -π/2:
    //   cos(-π/2)=0, sin(-π/2)=-1
    //
    // Centroid: cx=1, cy=0.
    // i1 at (0,0): dX=-1, dY=0 → dx=-1, dy=0 (metersPerLng/Lat=1 schematic)
    //   newLatM = dy*cos - dx*sin = 0*(0) - (-1)*(-1) = -1
    //   newLngM = dy*sin + dx*cos = 0*(-1) + (-1)*(0) = 0
    //   newY = cy + newLatM/1 = 0 + (-1) = -1   → schematicY=-1
    //   newX = cx + newLngM/1 = 1 + 0    = 1    → schematicX=1
    // i2 at (2,0): dX=+1, dY=0 → dx=+1, dy=0
    //   newLatM = 0*0 - 1*(-1) = 1
    //   newLngM = 0*(-1) + 1*0 = 0
    //   newY = 0 + 1 = 1   → schematicY=1
    //   newX = 1 + 0 = 1   → schematicX=1
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'schematic' } as any)
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'i1', locationLat: '0', locationLng: '0', schematicX: 0, schematicY: 0, rotation: 0 },
        { id: 'i2', locationLat: '0', locationLng: '0', schematicX: 2, schematicY: 0, rotation: 0 },
      ] as any)
      .mockResolvedValueOnce([{ itemGroupId: null }, { itemGroupId: null }] as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const result = await rotateSelection(SITE_ID, ['i1', 'i2'], 90)
    expect(result).toEqual({ status: 'ok' })

    const calls = vi.mocked(prisma.inventoryItem.update).mock.calls
    expect(calls).toHaveLength(2)

    const d1 = calls[0][0].data as any  // item at (0,0) → should go to (1,-1)
    const d2 = calls[1][0].data as any  // item at (2,0) → should go to (1,1)

    expect(d1.schematicX).toBeCloseTo(1, 5)
    expect(d1.schematicY).toBeCloseTo(-1, 5)
    expect(d1.rotation).toBe(90)

    expect(d2.schematicX).toBeCloseTo(1, 5)
    expect(d2.schematicY).toBeCloseTo(1, 5)
    expect(d2.rotation).toBe(90)
  })
})

// ─── setItemStatusByGroup ──────────────────────────────────────────────────────
//
// CONTRACT INCONSISTENCY: setItemStatusByGroup throws Error() on auth failure
// instead of returning { status: 'error', errors: [...] }.
// A caller that destructures `const { status } = await setItemStatusByGroup(...)`
// will crash with "Cannot destructure property 'status' of undefined" when the
// error is thrown. The other requireSiteOwner-based actions all return
// { status: 'error' }. This inconsistency is documented and tested below.

describe('setItemStatusByGroup — throws on auth failure (INCONSISTENT CONTRACT)', () => {
  it('throws "Not authenticated" instead of returning {status:error} when no session', async () => {
    // BUG: caller that does `const { status } = await setItemStatusByGroup(...)`
    // will crash here because a thrown Error is not destructurable.
    mockAuth.mockResolvedValue(null)
    await expect(setItemStatusByGroup('grp-1', 'active')).rejects.toThrow('Not authenticated')
  })

  it('throws "Not authorized" instead of returning {status:error} when wrong owner', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)
    await expect(setItemStatusByGroup('grp-1', 'active')).rejects.toThrow('Not authorized')
  })

  it('throws "Invalid item status" instead of returning {status:error} for bad status', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    await expect(setItemStatusByGroup('grp-1', 'bogus-status')).rejects.toThrow('Invalid item status')
  })
})

describe('setItemStatusByGroup — block release (founder 2026-12-17)', () => {
  function setup(members: { id: string; siteId: string }[]) {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue({ site: { userId: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue(members as any)
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: members.length } as any)
  }
  const members = [{ id: 's1', siteId: 'site-9' }, { id: 's2', siteId: 'site-9' }]

  it.each(['disabled', 'pool'])('-> %s releases the blocks of every seat of the parcel, before the write', async (status) => {
    setup(members)
    await setItemStatusByGroup('grp-1', status)
    expect(releaseBlocksForItems).toHaveBeenCalledWith('site-9', ['s1', 's2'])
    expect(vi.mocked(releaseBlocksForItems).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prisma.inventoryItem.updateMany).mock.invocationCallOrder[0])
  })

  it('-> active releases nothing (re-enabling restores no block)', async () => {
    setup(members)
    await setItemStatusByGroup('grp-1', 'active')
    expect(releaseBlocksForItems).not.toHaveBeenCalled()
  })
})

describe('setItemStatusByGroup — happy path', () => {
  it('updates all items in the group to the given valid status', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue({
      site: { userId: OWNER_ID },
    } as any)
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 3 } as any)

    const result = await setItemStatusByGroup('grp-1', 'active')
    expect(result).toEqual({ status: 'ok' })

    expect(vi.mocked(prisma.inventoryItem.updateMany)).toHaveBeenCalledWith({
      where: { itemGroupId: 'grp-1' },
      data: { status: 'active' },
    })
  })

  it('accepts all valid statuses: active, disabled, pool', async () => {
    for (const status of ['active', 'disabled', 'pool']) {
      vi.clearAllMocks()
      mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
      // Re-reset requireSiteOwner after clearAllMocks
      mockRequireSiteOwner.mockResolvedValue({ session: { user: { id: OWNER_ID } }, error: null } as any)
      vi.mocked(prisma.inventoryItem.findFirst).mockResolvedValue({
        site: { userId: OWNER_ID },
      } as any)
      vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)
      vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 's1', siteId: 'site-9' }] as any)

      const result = await setItemStatusByGroup('grp-1', status)
      expect(result).toEqual({ status: 'ok' })
    }
  })
})

// ─── getItemGroup ──────────────────────────────────────────────────────────────
//
// CONTRACT INCONSISTENCY: getItemGroup throws Error() on auth failure instead
// of returning { status: 'error', errors: [...] }. Same pattern as
// setItemStatusByGroup above.

describe('getItemGroup — throws on auth failure (INCONSISTENT CONTRACT)', () => {
  it('throws "Not authenticated" when no session', async () => {
    mockAuth.mockResolvedValue(null)
    await expect(getItemGroup('grp-1')).rejects.toThrow('Not authenticated')
  })

  it('throws "Not authorized" when group not found', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.itemGroup.findUnique).mockResolvedValue(null)
    await expect(getItemGroup('grp-1')).rejects.toThrow('Not authorized')
  })

  it('throws "Not authorized" when group has no items (empty items array)', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.itemGroup.findUnique).mockResolvedValue({
      id: 'grp-1',
      items: [],
    } as any)
    await expect(getItemGroup('grp-1')).rejects.toThrow('Not authorized')
  })

  it('throws "Not authorized" when group belongs to a different owner', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.itemGroup.findUnique).mockResolvedValue({
      id: 'grp-1',
      items: [{ site: { userId: OWNER_ID } }],
    } as any)
    await expect(getItemGroup('grp-1')).rejects.toThrow('Not authorized')
  })
})

describe('getItemGroup — happy path', () => {
  it('returns the full item group with items ordered by number when authorized', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)

    const ownershipCheckResult = {
      id: 'grp-1',
      items: [{ site: { userId: OWNER_ID } }],
    }
    const fullGroupResult = {
      id: 'grp-1',
      rows: 2,
      seatsPerRow: 3,
      items: [
        { id: 'item-1', number: 10101 },
        { id: 'item-2', number: 10102 },
      ],
    }
    // getItemGroup calls findUnique twice: first with select for ownership check,
    // then with full include for the return value.
    vi.mocked(prisma.itemGroup.findUnique)
      .mockResolvedValueOnce(ownershipCheckResult as any)
      .mockResolvedValueOnce(fullGroupResult as any)

    const result = await getItemGroup('grp-1')

    expect(result).toEqual(fullGroupResult)
    expect(vi.mocked(prisma.itemGroup.findUnique)).toHaveBeenCalledTimes(2)
    // First call: ownership check with select
    expect(vi.mocked(prisma.itemGroup.findUnique).mock.calls[0][0]).toMatchObject({
      where: { id: 'grp-1' },
    })
    // Second call: full include for return value
    expect(vi.mocked(prisma.itemGroup.findUnique).mock.calls[1][0]).toMatchObject({
      where: { id: 'grp-1' },
    })
  })
})

// ─── assignItemsToGroup ────────────────────────────────────────────────────────

describe('assignItemsToGroup — auth rejection', () => {
  it('returns error when not authenticated', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const result = await assignItemsToGroup(SITE_ID, ['i1'], 2)
    expect(result).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })

  it('returns error when not the site owner', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authorized' } as any)
    const result = await assignItemsToGroup(SITE_ID, ['i1'], 2)
    expect(result).toEqual({ status: 'error', errors: ['Not authorized'] })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })
})

describe('assignItemsToGroup — empty itemIds early-return', () => {
  it('returns ok without hitting the DB when itemIds is empty', async () => {
    const result = await assignItemsToGroup(SITE_ID, [], 2)
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })
})

describe('assignItemsToGroup — ownership scoping', () => {
  it('scopes updateMany to siteId so foreign item ids are not reassigned', async () => {
    // The DB where clause { id: { in: itemIds }, siteId } ensures that items
    // belonging to a different site will not match and won't be updated.
    // This test verifies the siteId filter is always present in the query.
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)

    await assignItemsToGroup(SITE_ID, ['owned-item', 'foreign-item'], 3)

    const call = vi.mocked(prisma.inventoryItem.updateMany).mock.calls[0][0]
    expect(call.where).toMatchObject({ siteId: SITE_ID })
  })
})

describe('assignItemsToGroup — happy path', () => {
  it('assigns the correct group and clears itemGroupId for the matching items', async () => {
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 2 } as any)

    const result = await assignItemsToGroup(SITE_ID, ['i1', 'i2'], 5)
    expect(result).toEqual({ status: 'ok' })

    expect(vi.mocked(prisma.inventoryItem.updateMany)).toHaveBeenCalledWith({
      where: { id: { in: ['i1', 'i2'] }, siteId: SITE_ID },
      data: { group: 5, itemGroupId: null },
    })
  })

  it('calls recomputeSeatLabels with the siteId after the update', async () => {
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(recomputeSeatLabels).mockResolvedValue(undefined as any)

    await assignItemsToGroup(SITE_ID, ['i1'], 2)

    expect(vi.mocked(recomputeSeatLabels)).toHaveBeenCalledWith(SITE_ID)
  })
})

// ─── removeItemsFromGroup ──────────────────────────────────────────────────────

describe('removeItemsFromGroup — auth rejection', () => {
  it('returns error when not authenticated', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authenticated' } as any)
    const result = await removeItemsFromGroup(SITE_ID, ['i1'])
    expect(result).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })

  it('returns error when not the site owner', async () => {
    mockRequireSiteOwner.mockResolvedValueOnce({ session: null, error: 'Not authorized' } as any)
    const result = await removeItemsFromGroup(SITE_ID, ['i1'])
    expect(result).toEqual({ status: 'error', errors: ['Not authorized'] })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })
})

describe('removeItemsFromGroup — empty itemIds early-return', () => {
  it('returns ok without hitting the DB when itemIds is empty', async () => {
    const result = await removeItemsFromGroup(SITE_ID, [])
    expect(result).toEqual({ status: 'ok' })
    expect(vi.mocked(prisma.inventoryItem.updateMany)).not.toHaveBeenCalled()
  })
})

describe('removeItemsFromGroup — ownership scoping', () => {
  it('scopes updateMany to siteId so foreign items are not removed from their group', async () => {
    // Same siteId scoping as assignItemsToGroup: foreign item ids silently
    // don't match because of the siteId filter in the where clause.
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)

    await removeItemsFromGroup(SITE_ID, ['owned-item', 'foreign-item'])

    const call = vi.mocked(prisma.inventoryItem.updateMany).mock.calls[0][0]
    expect(call.where).toMatchObject({ siteId: SITE_ID })
  })
})

describe('removeItemsFromGroup — happy path', () => {
  it('resets group to 0 and clears itemGroupId for the matching items', async () => {
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 2 } as any)

    const result = await removeItemsFromGroup(SITE_ID, ['i1', 'i2'])
    expect(result).toEqual({ status: 'ok' })

    expect(vi.mocked(prisma.inventoryItem.updateMany)).toHaveBeenCalledWith({
      where: { id: { in: ['i1', 'i2'] }, siteId: SITE_ID },
      data: { group: 0, itemGroupId: null },
    })
  })

  it('calls recomputeSeatLabels with the siteId after the update', async () => {
    vi.mocked(prisma.inventoryItem.updateMany).mockResolvedValue({ count: 1 } as any)
    vi.mocked(recomputeSeatLabels).mockResolvedValue(undefined as any)

    await removeItemsFromGroup(SITE_ID, ['i1'])

    expect(vi.mocked(recomputeSeatLabels)).toHaveBeenCalledWith(SITE_ID)
  })
})

// ─── Pool-sentinel exclusion from parcel geometry (track 020 / 2026-08-15) ──
//
// Pool seats (group extras) carry sentinel coordinates (~0,0) but share the
// parcel's group number. Including them in any average or orbit drags the
// result toward null island — the Brisa Marina incident: each ParcelForm apply
// shifted the whole parcel by anchor×(60/66) and PERSISTED it; ten applies
// left the parcel at (60/66)^10 ≈ 0.386 of its true coordinates. These tests
// encode the requirement that pool seats never participate in geometry, and
// that an insane centroid-preservation shift is skipped rather than persisted.

describe('parcel geometry excludes pool sentinels', () => {
  it('rearrange reads existing seats WITHOUT the pool band', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'i1', number: 10101, itemGroupId: 'ig-1', locationLat: '35.0', locationLng: '23.0' },
    ] as any)
    vi.mocked(prisma.itemGroup.update).mockResolvedValue({ id: 'ig-1' } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await syncChairsWithLayout(
      SITE_ID,
      {
        rows: 1, seatsPerRow: 2, horizontalGap: 1, verticalGap: 1, rotation: 0,
        group: 1, pairSeats: false, intraPairGap: 0, baseLat: 35.0, baseLng: 23.0,
      } as any,
      'rearrange'
    )

    const existingQuery = vi.mocked(prisma.inventoryItem.findMany).mock.calls[0]![0]
    expect(existingQuery?.where).toMatchObject({
      siteId: SITE_ID,
      group: 1,
      status: { not: 'pool' },
    })
  })

  it('rearrange SKIPS a corrupt centroid-preservation shift (no teleport persisted)', async () => {
    setLayoutMode('geo')
    // Existing seats are far from the anchor (corrupt state, e.g. a previously
    // poisoned run). The old behaviour shifted the regenerated grid AND the
    // stored anchor to the corrupt centroid; required behaviour: regenerate at
    // the sane anchor, unshifted.
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'i1', number: 10101, itemGroupId: 'ig-1', locationLat: '13.6', locationLng: '9.1' },
      { id: 'i2', number: 10102, itemGroupId: 'ig-1', locationLat: '13.6', locationLng: '9.1' },
    ] as any)
    vi.mocked(prisma.itemGroup.update).mockResolvedValue({ id: 'ig-1' } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await syncChairsWithLayout(
      SITE_ID,
      {
        rows: 1, seatsPerRow: 2, horizontalGap: 1, verticalGap: 1, rotation: 0,
        group: 1, pairSeats: false, intraPairGap: 0, baseLat: 35.0, baseLng: 23.0,
      } as any,
      'rearrange'
    )

    // The regenerated seats must land at the ANCHOR (≈35, ≈23), not at the
    // corrupt existing centroid (13.6, 9.1) — and the persisted ItemGroup
    // anchor must stay sane too. Seat writes are one batched unnest UPDATE.
    const { lats, lngs } = rearrangeCoordArrays()
    expect(lats.length).toBeGreaterThan(0)
    for (const lat of lats) expect(Math.abs(lat - 35.0)).toBeLessThan(0.01)
    for (const lng of lngs) expect(Math.abs(lng - 23.0)).toBeLessThan(0.01)
    const igData = vi.mocked(prisma.itemGroup.update).mock.calls[0]![0]!.data as {
      locationLat: string
      locationLng: string
    }
    expect(Math.abs(parseFloat(igData.locationLat) - 35.0)).toBeLessThan(0.01)
    expect(Math.abs(parseFloat(igData.locationLng) - 23.0)).toBeLessThan(0.01)
  })

  it('rearrange still applies a small, legitimate centroid shift', async () => {
    setLayoutMode('geo')
    // Existing seats sit ~0.001° from the anchor — a normal shape tweak.
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'i1', number: 10101, itemGroupId: 'ig-1', locationLat: '35.001', locationLng: '23.001' },
      { id: 'i2', number: 10102, itemGroupId: 'ig-1', locationLat: '35.001', locationLng: '23.001' },
    ] as any)
    vi.mocked(prisma.itemGroup.update).mockResolvedValue({ id: 'ig-1' } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    await syncChairsWithLayout(
      SITE_ID,
      {
        rows: 1, seatsPerRow: 2, horizontalGap: 1, verticalGap: 1, rotation: 0,
        group: 1, pairSeats: false, intraPairGap: 0, baseLat: 35.0, baseLng: 23.0,
      } as any,
      'rearrange'
    )

    // Centroid preservation should pull the regenerated grid to the seats'
    // actual location (≈35.001), not leave it at the raw anchor.
    const { lats } = rearrangeCoordArrays()
    expect(lats.length).toBeGreaterThan(0)
    const avgLat = lats.reduce((s, v) => s + v, 0) / lats.length
    expect(Math.abs(avgLat - 35.001)).toBeLessThan(0.0005)
  })

  it('rotateSelection ignores pool seats in the selection', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([
        { id: 'i1', locationLat: '35.0', locationLng: '23.0', rotation: 0 },
        { id: 'i2', locationLat: '35.001', locationLng: '23.0', rotation: 0 },
      ] as any)
      .mockResolvedValueOnce([
        { itemGroupId: 'ig-1' }, { itemGroupId: 'ig-1' }, { itemGroupId: null },
      ] as any)
      .mockResolvedValueOnce([
        { locationLat: '35.0', locationLng: '23.0' },
        { locationLat: '35.001', locationLng: '23.0' },
      ] as any)
    vi.mocked(prisma.inventoryItem.count).mockResolvedValue(2 as any)
    vi.mocked(prisma.itemGroup.findUnique).mockResolvedValue({ id: 'ig-1', rotation: 0 } as any)
    vi.mocked(prisma.itemGroup.update).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)

    const res = await rotateSelection(SITE_ID, ['i1', 'i2', 'pool-1'], 90)
    expect(res.status).toBe('ok')

    // The geometry read must exclude the pool band…
    const geometryQuery = vi.mocked(prisma.inventoryItem.findMany).mock.calls[0]![0]
    expect(geometryQuery?.where).toMatchObject({ status: { not: 'pool' } })

    // …and a pool seat in the selection must NOT stop the complete-parcel
    // anchor update (2 of 2 group members selected → anchor written).
    expect(vi.mocked(prisma.itemGroup.update)).toHaveBeenCalled()
    // The anchor centroid read is restricted to the parcel's own members.
    const centroidQuery = vi.mocked(prisma.inventoryItem.findMany).mock.calls[2]![0]
    expect(centroidQuery?.where).toMatchObject({ itemGroupId: 'ig-1' })
  })

  it('adjustItemSpacing and moveItems exclude the pool band from geometry reads', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    await adjustItemSpacing(SITE_ID, ['i1', 'i2'], 'horizontal', 1.5)
    // The GEOMETRY read must exclude the pool band. Later metadata reads
    // (group-membership gates) are exempt.
    expect(
      vi.mocked(prisma.inventoryItem.findMany).mock.calls[0]![0]?.where
    ).toMatchObject({ status: { not: 'pool' } })

    // moveItems is set-based since P4 — its pool exclusion lives in the SQL.
    await moveItems(SITE_ID, ['i1', 'i2'], 0.001, 0.001)
    expect(rawCall().sql).toContain("status <> 'pool'")
  })

  it('moveParcel shifts only real seats — pool sentinels stay put', async () => {
    setLayoutMode('geo')
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      { location_lat: '36.72', location_lng: '-4.42', schematic_x: null, schematic_y: null },
    ] as any)

    const dbg = await moveParcel(SITE_ID, 1, 36.721, -4.419)
    console.log('DBG moveParcel result:', JSON.stringify(dbg))

    // Set-based since P4 — the pool exclusion lives in the seat UPDATE's SQL.
    const { sql } = rawCall(0)
    expect(sql).toContain("status <> 'pool'")
    expect(sql).toContain('"group"')
  })
})

describe('syncChairsWithLayout — plan hamaca limit (CR-002)', () => {
  const config = { group: 1, rows: 1, seatsPerRow: 2, baseLat: 60.1, baseLng: 24.9,
    horizontalGap: 2.5, verticalGap: 2.5, intraPairGap: 0.3, rotation: 0,
    price: 25, category: 'sunbed', pairSeats: false }

  it('refuses a new parcel that would pass the limit, with no group or seats written', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(checkHamacaLimit).mockResolvedValueOnce({ allowed: false, current: 100, limit: 100, adding: 2, tier: 'STARTER' })

    const res = await syncChairsWithLayout(SITE_ID, config as any, 'create')

    expect(res).toEqual({ status: 'error', errors: [expect.stringMatching(/100 hamacas/)] })
    expect(vi.mocked(checkHamacaLimit)).toHaveBeenCalledWith(SITE_ID, 2)
    expect(vi.mocked(prisma.itemGroup.create)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.inventoryItem.createMany)).not.toHaveBeenCalled()
  })

  it('rearranging an over-limit parcel without growing it is never blocked', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ layoutMode: 'geo' } as any)
    vi.mocked(checkHamacaLimit).mockResolvedValue({ allowed: false, current: 150, limit: 100, adding: 1, tier: 'STARTER' })
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'a', number: 1, itemGroupId: 'g-1', sunbedGroupId: null, locationLat: '60.1', locationLng: '24.9', schematicX: null, schematicY: null },
      { id: 'b', number: 2, itemGroupId: 'g-1', sunbedGroupId: null, locationLat: '60.1', locationLng: '24.9', schematicX: null, schematicY: null },
    ] as any)
    vi.mocked(prisma.itemGroup.update).mockResolvedValue({ id: 'g-1' } as any)

    const res = await syncChairsWithLayout(SITE_ID, config as any, 'rearrange')

    expect(res).not.toEqual(expect.objectContaining({ status: 'error' }))
    expect(vi.mocked(checkHamacaLimit)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.inventoryItem.createMany)).not.toHaveBeenCalled()
    vi.mocked(checkHamacaLimit).mockResolvedValue({ allowed: true, current: 0, limit: 100, adding: 0, tier: 'STARTER' })
  })
})
