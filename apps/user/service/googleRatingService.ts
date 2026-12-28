// Server-only: reads GOOGLE_MAPS_API_KEY and writes Site. Never import from a client component.
import prisma from '@repo/data/PrismaCient'
import { isGooglePlaceId } from '@repo/data/google-place-id'
import { isGoogleRatingStale, type GoogleRatingSnapshot } from '@repo/data/google-rating'
import logger from '@/utils/logger'

/**
 * Stored Google rating snapshot (track 037, founder decision 2026-12-28 — accepted terms risk).
 * Venue pages refresh a stale snapshot after the response (`after()`); every surface renders
 * only what is stored.
 */

const FETCH_TIMEOUT_MS = 4000
/** A failing place is retried at most this often per server instance. */
export const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000

const lastAttempt = new Map<string, number>()

/** Test hook. */
export function resetGoogleRatingAttempts() {
  lastAttempt.clear()
}

/**
 * `fetchGoogleRating` resolves to the snapshot, `NO_RATING` when Google has no rating for the
 * place (a valid answer), or `null` on any failure.
 */
export const NO_RATING = Symbol('no-rating')

export async function fetchGoogleRating(
  placeId: string,
): Promise<GoogleRatingSnapshot | typeof NO_RATING | null> {
  const key = process.env.GOOGLE_MAPS_API_KEY
  if (!key || !isGooglePlaceId(placeId)) return null
  try {
    const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'rating,userRatingCount' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      cache: 'no-store',
    })
    if (!res.ok) {
      logger.error('Google rating fetch rejected', { status: res.status })
      return null
    }
    const body = (await res.json()) as { rating?: unknown; userRatingCount?: unknown }
    const { rating, userRatingCount } = body
    if (rating == null && userRatingCount == null) return NO_RATING
    if (typeof rating !== 'number' || !Number.isFinite(rating) || rating < 1 || rating > 5) return null
    if (typeof userRatingCount !== 'number' || !Number.isInteger(userRatingCount) || userRatingCount < 1) return null
    return { rating, count: userRatingCount }
  } catch (error) {
    logger.error('Google rating fetch failed', { error: error instanceof Error ? error.message : 'unknown' })
    return null
  }
}

/** Refresh the snapshot when stale. Never throws. */
export async function refreshGoogleRatingIfStale(site: {
  id: string
  googlePlaceId?: string | null
  googleRatingPlaceId?: string | null
  googleRatingFetchedAt?: Date | string | null
}): Promise<void> {
  try {
    if (!isGoogleRatingStale(site)) return
    const placeId = site.googlePlaceId as string
    const now = Date.now()
    const last = lastAttempt.get(site.id)
    if (last !== undefined && now - last < RETRY_AFTER_FAILURE_MS) return
    lastAttempt.set(site.id, now)

    const result = await fetchGoogleRating(placeId)
    if (result === null) return
    const snapshot = result === NO_RATING ? null : result
    await prisma.site.update({
      where: { id: site.id },
      data: {
        googleRating: snapshot?.rating ?? null,
        googleRatingCount: snapshot?.count ?? null,
        googleRatingFetchedAt: new Date(),
        googleRatingPlaceId: placeId,
      },
    })
    lastAttempt.delete(site.id)
  } catch (error) {
    logger.error('Google rating refresh failed', { error: error instanceof Error ? error.message : 'unknown' })
  }
}
