import { isGooglePlaceId } from '@repo/data/google-place-id'

/**
 * Track 037: the live Google rating renders on the standard venue page only —
 * never on white-label (branded) pages, and only for a well-formed place ID.
 */
export function shouldShowGoogleRating(placeId: unknown, branded: boolean): placeId is string {
  return !branded && isGooglePlaceId(placeId)
}
