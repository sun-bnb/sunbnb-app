import { describe, it, expect } from 'vitest'
import { buildDirectionsUrl, amenityKeys, groupMenu, formatMenuPrice } from './venue-content'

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
