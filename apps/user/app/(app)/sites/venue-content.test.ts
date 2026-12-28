import { describe, it, expect } from 'vitest'
import { AMENITY_KEYS } from '@repo/data/site-amenities'
import {
  buildDirectionsUrl, amenityKeys, compactAmenityKeys, galleryImages, countryDisplayName, groupMenu, formatMenuPrice, formatWallClockTime,
} from './venue-content'
import { AMENITY_ICON, AMENITY_LABEL_KEY } from '@/components/site/amenity-meta'
import en from '@/messages/en.json'
import es from '@/messages/es.json'
import fi from '@/messages/fi.json'

const PLACE = 'ChIJN1t_tDeuEmsRUsoyG83frY4'

describe('buildDirectionsUrl', () => {
  it('uses coordinates only without a place id', () => {
    const u = new URL(buildDirectionsUrl({ locationLat: '39.85', locationLng: '3.12' })!)
    expect(u.origin + u.pathname).toBe('https://www.google.com/maps/dir/')
    expect(u.searchParams.get('api')).toBe('1')
    expect(u.searchParams.get('destination')).toBe('39.85,3.12')
    expect(u.searchParams.has('destination_place_id')).toBe(false)
  })
  it('adds destination_place_id for a valid place id', () => {
    const u = new URL(buildDirectionsUrl({ locationLat: '39.85', locationLng: '3.12', googlePlaceId: PLACE })!)
    expect(u.searchParams.get('destination_place_id')).toBe(PLACE)
  })
  it('ignores a malformed place id instead of putting it in the URL', () => {
    const url = buildDirectionsUrl({ locationLat: '1', locationLng: '2', googlePlaceId: 'a&b=c d' })!
    expect(url).not.toContain('destination_place_id')
    expect(url).not.toContain('b=c')
  })
  it('returns null for unusable coordinates', () => {
    expect(buildDirectionsUrl({ locationLat: '', locationLng: '3' })).toBeNull()
    expect(buildDirectionsUrl({ locationLat: 'abc', locationLng: '3' })).toBeNull()
    expect(buildDirectionsUrl({ locationLat: '91', locationLng: '3' })).toBeNull()
    expect(buildDirectionsUrl({ locationLat: null, locationLng: '3' })).toBeNull()
  })
})

describe('amenityKeys', () => {
  it('keeps known values in canonical order, de-duplicated', () => {
    expect(amenityKeys(['rental', 'wc', 'wc', 'drinks'])).toEqual(['wc', 'drinks', 'rental'])
  })
  it('drops unknown values and tolerates empty input', () => {
    expect(amenityKeys(['spa', 'food'])).toEqual(['food'])
    expect(amenityKeys(undefined)).toEqual([])
  })
})

describe('groupMenu', () => {
  const p = (id: string, category: string | null, totalPrice = 1, soldOut = false) =>
    ({ id, name: id, category, totalPrice, soldOut })

  it('orders groups like Menu.tsx and treats a null category as food', () => {
    const { groups } = groupMenu([p('a', 'accessory'), p('b', 'drink'), p('c', null), p('d', 'snack')])
    expect(groups.map(g => g.category)).toEqual(['food', 'drink', 'snack', 'accessory'])
    expect(groups[0]!.items.map(i => i.id)).toEqual(['c'])
  })
  it('hides sold-out products and unknown categories', () => {
    const { groups, total } = groupMenu([p('a', 'food', 1, true), p('b', 'souvenir'), p('c', 'food')])
    expect(total).toBe(1)
    expect(groups[0]!.items.map(i => i.id)).toEqual(['c'])
  })
  it('limits across groups in display order and reports the full total', () => {
    const items = [p('f1', 'food'), p('f2', 'food'), p('f3', 'food'), p('d1', 'drink'), p('d2', 'drink')]
    const r = groupMenu(items, 4)
    expect(r.total).toBe(5)
    expect(r.shown).toBe(4)
    expect(r.groups.map(g => g.items.length)).toEqual([3, 1])
    expect(groupMenu(items, 3).groups.map(g => g.category)).toEqual(['food'])
  })
  it('no limit shows everything', () => {
    expect(groupMenu([p('a', 'food'), p('b', 'drink')]).shown).toBe(2)
  })
})

describe('formatMenuPrice', () => {
  it('formats as the ordering menu does', () => {
    expect(formatMenuPrice(4)).toBe('€4.00')
    expect(formatMenuPrice(12.5)).toBe('€12.50')
  })
})

describe('amenities (shared vocabulary)', () => {
  it('every shared key has an icon and a label in all three languages', () => {
    for (const k of AMENITY_KEYS) {
      expect(AMENITY_ICON[k], k).toBeDefined()
      for (const m of [en, es, fi]) {
        expect((m.SiteView as Record<string, string>)[AMENITY_LABEL_KEY[k]], `${k}`).toBeTruthy()
      }
    }
  })
  it('keeps new keys, in canonical order', () => {
    expect(amenityKeys(['towels', 'wifi', 'wc'])).toEqual(['wc', 'wifi', 'towels'])
  })
  it('compact list drops unknown keys and shows at most four', () => {
    expect(compactAmenityKeys(['spa', 'towels', 'wifi', 'wc', 'food', 'pool', 'bar'])).toEqual(['wc', 'food', 'bar', 'wifi'])
    expect(compactAmenityKeys(['spa', 'nonsense'])).toEqual([])
    expect(compactAmenityKeys(null)).toEqual([])
  })
})

describe('galleryImages', () => {
  const img = (url: string, extra = {}) => ({ url, width: 10, height: 5, alt: null, ...extra })
  it('puts the cover first, then extras in the given order', () => {
    const g = galleryImages({ image: 'c.jpg', imageWidth: 1, imageHeight: 2, images: [img('a.jpg'), img('b.jpg')] })
    expect(g.map(i => i.url)).toEqual(['c.jpg', 'a.jpg', 'b.jpg'])
    expect(g[0]).toMatchObject({ width: 1, height: 2 })
  })
  it('dedupes by URL, so an extra equal to the cover is not repeated', () => {
    expect(galleryImages({ image: 'c.jpg', images: [img('a.jpg'), img('c.jpg'), img('a.jpg')] }).map(i => i.url)).toEqual(['c.jpg', 'a.jpg'])
  })
  it('works without a cover or without extras, skipping blanks', () => {
    expect(galleryImages({ image: null, images: [img('a.jpg'), img('  ')] }).map(i => i.url)).toEqual(['a.jpg'])
    expect(galleryImages({ image: 'c.jpg' })).toHaveLength(1)
    expect(galleryImages({})).toEqual([])
  })
  it('keeps a stored alt, trimmed; blank alt becomes null', () => {
    const g = galleryImages({ images: [img('a.jpg', { alt: ' Sea view ' }), img('b.jpg', { alt: ' ' })] })
    expect(g.map(i => i.alt)).toEqual(['Sea view', null])
  })
})

describe('countryDisplayName', () => {
  it('localises a code and falls back to the code for garbage', () => {
    expect(countryDisplayName('ES', 'en')).toBe('Spain')
    expect(countryDisplayName('es', 'fi')).toBe('Espanja')
    expect(countryDisplayName('!!', 'en')).toBe('!!')
    expect(countryDisplayName('', 'en')).toBeUndefined()
  })
})

describe('formatWallClockTime', () => {
  it('reads the stored wall-clock time in UTC, whatever the runtime zone', () => {
    expect(formatWallClockTime(new Date('2000-01-01T09:00:00.000Z'))).toBe('09:00')
    expect(formatWallClockTime('2000-01-01T19:30:00.000Z')).toBe('19:30')
  })
  it('returns an empty string for an invalid value', () => {
    expect(formatWallClockTime('not a date')).toBe('')
  })
})
