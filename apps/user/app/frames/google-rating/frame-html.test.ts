import { describe, expect, it } from 'vitest'
import { buildRatingFrameHtml, ratingFrameKey } from './frame-html'

const KEY = 'AIzaTestKey_0123456789-abcdefghijklmn'
const PLACE = 'ChIJVQ_wY-38cg0R91SkPmmDPj4'

describe('ratingFrameKey', () => {
  it('prefers the dedicated Places UI Kit key', () => {
    expect(ratingFrameKey({ NEXT_PUBLIC_GOOGLE_PLACES_UI_KIT_KEY: KEY, NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY: KEY + 'x' })).toBe(KEY)
  })
  it('falls back to the map key', () => {
    expect(ratingFrameKey({ NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY: KEY })).toBe(KEY)
  })
  it('rejects a missing or malformed key', () => {
    expect(ratingFrameKey({})).toBeNull()
    expect(ratingFrameKey({ NEXT_PUBLIC_GOOGLE_PLACES_UI_KIT_KEY: 'bad"key</script>aaaaaaaaaaaaaaaa' })).toBeNull()
  })
})

describe('buildRatingFrameHtml', () => {
  it('builds a document for a valid place ID', () => {
    const html = buildRatingFrameHtml(PLACE, 'es', KEY)!
    expect(html).toContain(`"placeId":"${PLACE}"`)
    expect(html).toContain(`key=${KEY}`)
    expect(html).toContain('language=es')
    expect(html).toContain('gmp-place-rating')
  })
  it('falls back to English for an unusable language', () => {
    expect(buildRatingFrameHtml(PLACE, 'es"><script>', KEY)).toContain('language=en')
    expect(buildRatingFrameHtml(PLACE, null, KEY)).toContain('<html lang="en">')
  })
  it('returns null for a bad place ID or no key', () => {
    expect(buildRatingFrameHtml('</script><script>alert(1)', 'en', KEY)).toBeNull()
    expect(buildRatingFrameHtml(null, 'en', KEY)).toBeNull()
    expect(buildRatingFrameHtml(PLACE, 'en', null)).toBeNull()
  })
})
