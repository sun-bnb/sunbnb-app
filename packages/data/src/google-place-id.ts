/**
 * Google Maps place ID validation — pure and client-safe (no Prisma import).
 * Track 037: `Site.googlePlaceId` is the only Places datum we persist.
 */
export const GOOGLE_PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,300}$/

export function isGooglePlaceId(value: unknown): value is string {
  return typeof value === 'string' && GOOGLE_PLACE_ID_PATTERN.test(value)
}
