import { describe, expect, it } from 'vitest'
import {
  GOOGLE_RATING_MAX_AGE_MS,
  currentGoogleRating,
  googleMapsPlaceUrl,
  isGoogleRatingStale,
} from './google-rating'

const PID = 'ChIJqz8q6qLazRIRQLmnnzHbMS0'
const ok = { googlePlaceId: PID, googleRatingPlaceId: PID, googleRating: 4.5, googleRatingCount: 70 }
const now = new Date('2026-12-28T12:00:00Z')

describe('currentGoogleRating', () => {
  it('returns the snapshot when valid', () => {
    expect(currentGoogleRating(ok)).toEqual({ rating: 4.5, count: 70 })
  })
  it('null when the listing changed', () => {
    expect(currentGoogleRating({ ...ok, googleRatingPlaceId: 'other' })).toBeNull()
    expect(currentGoogleRating({ ...ok, googleRatingPlaceId: null })).toBeNull()
  })
  it('null for missing or invalid place id', () => {
    expect(currentGoogleRating({ ...ok, googlePlaceId: null, googleRatingPlaceId: null })).toBeNull()
    expect(currentGoogleRating({ ...ok, googlePlaceId: 'bad id!', googleRatingPlaceId: 'bad id!' })).toBeNull()
  })
  it('validates rating range and finiteness', () => {
    for (const r of [0, 0.9, 5.1, NaN, Infinity, null, undefined]) {
      expect(currentGoogleRating({ ...ok, googleRating: r as number })).toBeNull()
    }
    expect(currentGoogleRating({ ...ok, googleRating: 1 })).not.toBeNull()
    expect(currentGoogleRating({ ...ok, googleRating: 5 })).not.toBeNull()
  })
  it('validates count is an integer >= 1', () => {
    for (const c of [0, -3, 2.5, NaN, null, undefined]) {
      expect(currentGoogleRating({ ...ok, googleRatingCount: c as number })).toBeNull()
    }
    expect(currentGoogleRating({ ...ok, googleRatingCount: 1 })).not.toBeNull()
  })
})

describe('isGoogleRatingStale', () => {
  const fresh = new Date(now.getTime() - 1000)
  it('false without a valid place id', () => {
    expect(isGoogleRatingStale({ googlePlaceId: null }, now)).toBe(false)
    expect(isGoogleRatingStale({ googlePlaceId: 'bad id!' }, now)).toBe(false)
  })
  it('false when fresh and same place', () => {
    expect(isGoogleRatingStale({ ...ok, googleRatingFetchedAt: fresh }, now)).toBe(false)
  })
  it('true when snapshot place differs', () => {
    expect(isGoogleRatingStale({ ...ok, googleRatingPlaceId: 'x', googleRatingFetchedAt: fresh }, now)).toBe(true)
  })
  it('true when fetchedAt missing or invalid', () => {
    expect(isGoogleRatingStale({ ...ok, googleRatingFetchedAt: null }, now)).toBe(true)
    expect(isGoogleRatingStale({ ...ok, googleRatingFetchedAt: 'nope' }, now)).toBe(true)
  })
  it('boundary: exactly max age is fresh, one ms over is stale; accepts ISO strings', () => {
    const at = (ms: number) => new Date(now.getTime() - ms).toISOString()
    expect(isGoogleRatingStale({ ...ok, googleRatingFetchedAt: at(GOOGLE_RATING_MAX_AGE_MS) }, now)).toBe(false)
    expect(isGoogleRatingStale({ ...ok, googleRatingFetchedAt: at(GOOGLE_RATING_MAX_AGE_MS + 1) }, now)).toBe(true)
  })
})

describe('googleMapsPlaceUrl', () => {
  it('builds and encodes', () => {
    expect(googleMapsPlaceUrl(PID)).toBe(`https://www.google.com/maps/place/?q=place_id:${PID}`)
    expect(googleMapsPlaceUrl('a b&c')).toBe('https://www.google.com/maps/place/?q=place_id:a%20b%26c')
  })
})
