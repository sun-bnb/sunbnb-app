import { describe, it, expect } from 'vitest'
import { AMENITY_KEYS } from '@repo/data/site-amenities'
import { AMENITY_ICONS, compactAmenities } from './amenity-icons'
import { AMENITY_GROUPS } from './amenity-groups'

describe('amenity vocabulary in the partner app', () => {
  it('has an icon for every key', () => {
    for (const k of AMENITY_KEYS) expect(AMENITY_ICONS[k]).toBeTruthy()
  })
  it('shows every key in exactly one picker group', () => {
    const grouped = AMENITY_GROUPS.flatMap(g => g.keys)
    expect([...grouped].sort()).toEqual([...AMENITY_KEYS].sort())
  })
  it('compactAmenities skips unknown keys, caps at four, keeps canonical order', () => {
    expect(compactAmenities(['spa', 'towels', 'wc', 'bogus', 'food', 'drinks', 'rental'])).toEqual(['wc', 'food', 'drinks', 'rental'])
    expect(compactAmenities(['spa'])).toEqual([])
    expect(compactAmenities(null)).toEqual([])
  })
})
