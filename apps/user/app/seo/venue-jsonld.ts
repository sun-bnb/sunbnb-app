/**
 * Pure JSON-LD builders (track 037 P2). No I/O; the page passes in plain data.
 *
 * `address` is emitted only for a complete typed venue address (track 037 P3b).
 * Deliberately absent: `aggregateRating` (no first-party reviews; Google's rating is shown live under
 * Google's terms and must never be marked up as ours).
 */

import { isCompleteAddress, type SiteAddress } from '@repo/data/site-address'

export type VenueJsonLdInput = {
  name: string
  description?: string | null
  /** One URL, or the gallery's URLs (cover first); one-element lists collapse to a string. */
  image?: string | string[] | null
  /** The venue's typed address; emitted only when street + city + a valid country are present. */
  address?: SiteAddress | null
  /** Absolute canonical URL of the venue page. */
  url: string
  locationLat?: string | null
  locationLng?: string | null
  price?: number | null
  /** Stored as 2000-01-01THH:MM:00Z (UTC clock time); `day` is 1 = Monday .. 7 = Sunday. */
  workingHours?: { day: number; openTime: Date; closeTime: Date }[]
}

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const

function hhmm(d: Date): string {
  const h = String(d.getUTCHours()).padStart(2, '0')
  const m = String(d.getUTCMinutes()).padStart(2, '0')
  return `${h}:${m}`
}

/** Days without a row are closed, so they simply produce no specification. */
export function openingHoursSpecification(hours: VenueJsonLdInput['workingHours']) {
  return (hours ?? [])
    .filter((h) => Number.isInteger(h.day) && h.day >= 1 && h.day <= 7)
    .sort((a, b) => a.day - b.day)
    .map((h) => ({
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: DAY_NAMES[h.day - 1],
      opens: hhmm(new Date(h.openTime)),
      closes: hhmm(new Date(h.closeTime)),
    }))
}

function finiteCoord(v: string | null | undefined): number | null {
  if (v == null || v.trim() === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function imageProperty(image: VenueJsonLdInput['image']): string | string[] | undefined {
  if (Array.isArray(image)) {
    const urls = image.filter((u) => typeof u === 'string' && u.trim() !== '')
    if (urls.length === 0) return undefined
    return urls.length === 1 ? urls[0] : urls
  }
  return image || undefined
}

function postalAddress(address: SiteAddress | null | undefined) {
  if (!address || !isCompleteAddress(address)) return null
  const postalCode = address.postalCode?.trim()
  return {
    '@type': 'PostalAddress',
    streetAddress: address.street!.trim(),
    addressLocality: address.city!.trim(),
    ...(postalCode && { postalCode }),
    addressCountry: address.country!.trim().toUpperCase(),
  }
}

export function buildLocalBusinessJsonLd(site: VenueJsonLdInput) {
  const lat = finiteCoord(site.locationLat)
  const lng = finiteCoord(site.locationLng)
  const hours = openingHoursSpecification(site.workingHours)
  const description = site.description?.trim()
  const image = imageProperty(site.image)
  const address = postalAddress(site.address)

  return {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: site.name,
    url: site.url,
    ...(description && { description }),
    ...(image && { image }),
    ...(address && { address }),
    // 0,0 is the "unset" sentinel used by discovery (location_lat != '0').
    ...(lat !== null && lng !== null && !(lat === 0 && lng === 0) && {
      geo: { '@type': 'GeoCoordinates', latitude: lat, longitude: lng },
    }),
    ...(hours.length > 0 && { openingHoursSpecification: hours }),
    ...(site.price != null && site.price > 0 && { priceRange: `€${site.price.toFixed(2)}` }),
  }
}

export function buildBreadcrumbJsonLd(origin: string, venue: { name: string; url: string }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: origin },
      { '@type': 'ListItem', position: 2, name: 'Beaches', item: `${origin}/sites` },
      { '@type': 'ListItem', position: 3, name: venue.name, item: venue.url },
    ],
  }
}

export function buildHomeJsonLd(origin: string) {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Sunbnb',
      url: origin,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'Sunbnb',
      url: origin,
      logo: `${origin}/sunbnb-thumbnail.png`,
    },
  ]
}

/** Serialise for an inline <script>: `<` is escaped so partner text can never close the tag. */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}
