import { isGooglePlaceId } from '@repo/data/google-place-id'
import { AMENITY_KEYS, isAmenityKey, normalizeAmenities, type AmenityKey } from '@repo/data/site-amenities'

/**
 * Pure helpers behind the standard venue page's content sections (track 037
 * P3a). No React / Next imports so tests never load components.
 */

// ── Directions ─────────────────────────────────────────────────────────────

/**
 * Google Maps directions deep link (`maps/dir/?api=1`). `destination` is always
 * the venue's coordinates; a well-formed place ID adds `destination_place_id` so
 * Google resolves the listing. Returns null when the coordinates are unusable
 * (we never guess a destination).
 * The typed postal address is deliberately never used here.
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

export { AMENITY_KEYS, isAmenityKey, type AmenityKey }

/** Known amenities of a venue, de-duplicated, in the canonical display order. Unknown values are dropped. */
export function amenityKeys(services: readonly string[] | null | undefined): AmenityKey[] {
  return normalizeAmenities(services ?? [])
}

/** How many icons the compact renderers (list cards, branded header) draw. */
export const COMPACT_AMENITY_LIMIT = 4

/**
 * Known amenities for the compact icon renderers: canonical order, at most
 * four, so an unknown or newly added key can never draw an empty box.
 */
export function compactAmenityKeys(services: readonly string[] | null | undefined): AmenityKey[] {
  return amenityKeys(services).slice(0, COMPACT_AMENITY_LIMIT)
}

// ── Gallery ────────────────────────────────────────────────────────────────

export interface GalleryImage {
  url: string
  width: number | null
  height: number | null
  alt: string | null
}

/**
 * The venue's photos in display order: the cover (`Site.image`) first, then
 * the extra `SiteImage` rows by position, de-duplicated by URL. Blank URLs
 * are skipped. `images` is expected already ordered by position.
 */
export function galleryImages(site: {
  image?: string | null
  imageWidth?: number | null
  imageHeight?: number | null
  images?: readonly { url: string; width?: number | null; height?: number | null; alt?: string | null }[] | null
}): GalleryImage[] {
  const out: GalleryImage[] = []
  const seen = new Set<string>()
  const add = (url: string | null | undefined, width?: number | null, height?: number | null, alt?: string | null) => {
    const u = url?.trim()
    if (!u || seen.has(u)) return
    seen.add(u)
    out.push({ url: u, width: width ?? null, height: height ?? null, alt: alt?.trim() || null })
  }
  add(site.image, site.imageWidth, site.imageHeight)
  for (const i of site.images ?? []) add(i.url, i.width, i.height, i.alt)
  return out
}

/** Localised country name for an ISO alpha-2 code; the code itself when unknown. */
export function countryDisplayName(code: string | null | undefined, locale: string): string | undefined {
  const c = code?.trim().toUpperCase()
  if (!c) return undefined
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(c) ?? c
  } catch {
    return c
  }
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

/**
 * Opening hours are stored as wall-clock times on a fixed UTC date (the partner app writes
 * `2000-01-01T<HH:MM>:00.000Z`), so they must be read back in UTC. Formatting them in the
 * runtime's local zone shifted them by the viewer's offset and made the server HTML (UTC) and
 * the browser disagree, which is a hydration error.
 */
export function formatWallClockTime(value: Date | string): string {
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}
