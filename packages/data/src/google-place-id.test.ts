import { describe, expect, it } from 'vitest'
import { GOOGLE_PLACE_ID_PATTERN, isGooglePlaceId } from './google-place-id'

describe('isGooglePlaceId', () => {
  it('accepts real place IDs', () => {
    expect(isGooglePlaceId('ChIJqz8q6qLazRIRQLmnnzHbMS0')).toBe(true)
    expect(isGooglePlaceId('EiNfoo_bar-baz')).toBe(true)
    expect(isGooglePlaceId('a'.repeat(300))).toBe(true)
  })
  it('rejects empty, too long, and unsafe strings', () => {
    expect(isGooglePlaceId('')).toBe(false)
    expect(isGooglePlaceId('a'.repeat(301))).toBe(false)
    expect(isGooglePlaceId('ChIJ abc')).toBe(false)
    expect(isGooglePlaceId('ChIJ/../x')).toBe(false)
    expect(isGooglePlaceId('abc\n')).toBe(false)
  })
  it('rejects non-strings', () => {
    for (const v of [null, undefined, 42, {}, ['ChIJabc']]) expect(isGooglePlaceId(v)).toBe(false)
  })
  it('is not stateful (no g flag)', () => {
    expect(GOOGLE_PLACE_ID_PATTERN.global).toBe(false)
  })
})
