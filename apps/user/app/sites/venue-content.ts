import { isGooglePlaceId } from '@repo/data/google-place-id'

/**
 * Pure helpers behind the standard venue page's content sections (track 037
 * P3a). No React / Next imports so tests never load components.
 */

// ── Directions ─────────────────────────────────────────────────────────────

/**
 * Google Maps directions deep link (`maps/dir/?api=1`). `destination` is always
 * the venue's coordinates; a well-formed place ID adds `destination_place_id` so
 * Google resolves the listing. Returns null when the coordinates are unusable
 * (we never guess a destination). We store no postal address, so none is built.
 */
export function buildDirectionsUrl(site: {
  locationLat?: string | number | null
  locationLng?: string | number | null
  googlePlaceId?: string | null
}): string | null {
  // Number('') and Number(null) are 0 — a blank coordinate must not become "0,0".
  const blank = (v: unknown) => v == null || (typeof v === 'string' && v.trim() === '')
  if (blank(site.locationLat) || blank(site.locationLng)) return null
  const lat = Number(site.locationLat)
  const lng = Number(site.locationLng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  const params = new URLSearchParams({ api: '1', destination: `${lat},${lng}` })
  if (isGooglePlaceId(site.googlePlaceId)) params.set('destination_place_id', site.googlePlaceId)
  return `https://www.google.com/maps/dir/?${params.toString()}`
}

// ── Amenities ──────────────────────────────────────────────────────────────

/** The values the partner app can set on `Site.services` (step-content / content view). */
export const AMENITY_KEYS = ['wc', 'food', 'drinks', 'rental'] as const
export type AmenityKey = (typeof AMENITY_KEYS)[number]

/** Known amenities of a venue, de-duplicated, in the canonical display order. Unknown values are dropped. */
export function amenityKeys(services: readonly string[] | null | undefined): AmenityKey[] {
  const set = new Set(services ?? [])
  return AMENITY_KEYS.filter(k => set.has(k))
}

// ── Menu preview ───────────────────────────────────────────────────────────

/** Same order and set as `reservations/[id]/Menu.tsx` (CATEGORY_ORDER). */
export const MENU_CATEGORY_ORDER = ['food', 'drink', 'snack', 'accessory'] as const
export type MenuCategory = (typeof MENU_CATEGORY_ORDER)[number]

export interface MenuPreviewProduct {
  id: string
  name: string
  category: string | null
  totalPrice: number
  soldOut?: boolean
}

export interface MenuGroup {
  category: MenuCategory
  items: MenuPreviewProduct[]
}

/** Menu.tsx's price format. */
export const formatMenuPrice = (n: number) => `€${n.toFixed(2)}`

/**
 * Group products as the ordering menu does: fixed category order, a missing
 * category counts as food, sold-out products and unknown categories are left
 * out. `limit` keeps the first N items across the groups (in display order) and
 * drops groups that end up empty; `total` is the full count so the UI can offer
 * "show all".
 */
export function groupMenu(
  products: readonly MenuPreviewProduct[],
  limit?: number,
): { groups: MenuGroup[]; total: number; shown: number } {
  const all = MENU_CATEGORY_ORDER.map(category => ({
    category,
    items: products.filter(p => !p.soldOut && (p.category ?? 'food') === category),
  })).filter(g => g.items.length > 0)
  const total = all.reduce((n, g) => n + g.items.length, 0)

  let left = limit === undefined ? Infinity : Math.max(0, limit)
  const groups: MenuGroup[] = []
  for (const g of all) {
    if (left <= 0) break
    const items = g.items.slice(0, left)
    left -= items.length
    groups.push({ category: g.category, items })
  }
  return { groups, total, shown: groups.reduce((n, g) => n + g.items.length, 0) }
}
