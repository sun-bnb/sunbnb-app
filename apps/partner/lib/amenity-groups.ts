import type { AmenityKey } from '@repo/data/site-amenities'

/** Display grouping only; every key must appear once (pinned by amenity-icons.test.ts). */
export const AMENITY_GROUPS: { id: 'basics' | 'food' | 'activities'; keys: AmenityKey[] }[] = [
  { id: 'basics', keys: ['wc', 'showers', 'changing_rooms', 'towels', 'parking', 'accessible', 'wifi'] },
  { id: 'food', keys: ['food', 'drinks', 'restaurant', 'bar'] },
  { id: 'activities', keys: ['rental', 'pool', 'kids_area', 'music', 'massage', 'lifeguard'] },
]
