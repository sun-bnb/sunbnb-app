import { describe, expect, it } from "vitest";
import {
  AMENITY_KEYS,
  isAmenityKey,
  normalizeAmenities,
} from "./site-amenities";

describe("site-amenities", () => {
  it("has the decided ordered keys and no spa", () => {
    expect(AMENITY_KEYS).toHaveLength(17);
    expect(AMENITY_KEYS.slice(0, 4)).toEqual([
      "wc",
      "food",
      "drinks",
      "rental",
    ]);
    expect(isAmenityKey("spa")).toBe(false);
  });

  it("isAmenityKey rejects non-strings and unknown strings", () => {
    expect(isAmenityKey("wifi")).toBe(true);
    expect(isAmenityKey("WIFI")).toBe(false);
    expect(isAmenityKey(1)).toBe(false);
    expect(isAmenityKey(null)).toBe(false);
  });

  it("normalizeAmenities dedupes, drops unknown and sorts canonically", () => {
    expect(
      normalizeAmenities(["towels", "wc", "spa", "wc", 7, "food"]),
    ).toEqual(["wc", "food", "towels"]);
  });

  it("normalizeAmenities returns [] for non-arrays", () => {
    for (const v of [undefined, null, "wc", {}, 3])
      expect(normalizeAmenities(v)).toEqual([]);
  });
});
