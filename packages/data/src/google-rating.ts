/**
 * Google rating snapshot helpers — pure and client-safe (no Prisma import).
 * Track 037 (founder decision 2026-12-28): `Site.googleRating*` is a stored snapshot, valid only
 * while `googleRatingPlaceId` equals the site's current `googlePlaceId`. Never feed it into our own
 * AggregateRating JSON-LD.
 */
import { isGooglePlaceId } from './google-place-id'

export const GOOGLE_RATING_MAX_AGE_MS = 24 * 60 * 60 * 1000

export type GoogleRatingSnapshot = { rating: number; count: number }

export function currentGoogleRating(site: {
  googlePlaceId?: string | null
  googleRating?: number | null
  googleRatingCount?: number | null
  googleRatingPlaceId?: string | null
}): GoogleRatingSnapshot | null {
  const { googlePlaceId, googleRating, googleRatingCount, googleRatingPlaceId } = site
  if (!isGooglePlaceId(googlePlaceId) || googlePlaceId !== googleRatingPlaceId) return null
  if (typeof googleRating !== 'number' || !Number.isFinite(googleRating)) return null
  if (googleRating < 1 || googleRating > 5) return null
  if (typeof googleRatingCount !== 'number' || !Number.isInteger(googleRatingCount)) return null
  if (googleRatingCount < 1) return null
  return { rating: googleRating, count: googleRatingCount }
}

export function isGoogleRatingStale(
  site: {
    googlePlaceId?: string | null
    googleRatingPlaceId?: string | null
    googleRatingFetchedAt?: Date | string | null
  },
  now: Date = new Date(),
): boolean {
  if (!isGooglePlaceId(site.googlePlaceId)) return false
  if (site.googleRatingPlaceId !== site.googlePlaceId) return true
  const raw = site.googleRatingFetchedAt
  if (raw == null) return true
  const fetched = raw instanceof Date ? raw.getTime() : new Date(raw).getTime()
  if (!Number.isFinite(fetched)) return true
  return now.getTime() - fetched > GOOGLE_RATING_MAX_AGE_MS
}

export function googleMapsPlaceUrl(placeId: string): string {
  return `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`
}
