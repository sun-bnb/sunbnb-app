/**
 * Venue amenity vocabulary — pure and client-safe (no imports). Track 037 P3b.
 * Stored in `Site.services String[]`; the order here is the canonical display order.
 * `spa` is deliberately NOT a key (tests use it as the unknown value).
 */
export const AMENITY_KEYS = [
  "wc",
  "food",
  "drinks",
  "rental",
  "restaurant",
  "bar",
  "showers",
  "changing_rooms",
  "wifi",
  "parking",
  "accessible",
  "lifeguard",
  "kids_area",
  "pool",
  "music",
  "massage",
  "towels",
] as const;

export type AmenityKey = (typeof AMENITY_KEYS)[number];

export function isAmenityKey(value: unknown): value is AmenityKey {
  return (
    typeof value === "string" &&
    (AMENITY_KEYS as readonly string[]).includes(value)
  );
}

/** Dedupe, drop unknown keys, return in canonical order. Non-array input → []. */
export function normalizeAmenities(values: unknown): AmenityKey[] {
  if (!Array.isArray(values)) return [];
  const present = new Set<string>(values.filter(isAmenityKey));
  return AMENITY_KEYS.filter((k) => present.has(k));
}
