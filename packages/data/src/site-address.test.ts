import { describe, expect, it } from "vitest";
import {
  SITE_ADDRESS_COUNTRIES,
  formatSiteAddress,
  isCompleteAddress,
  isDisplayableAddress,
  isSiteAddressCountry,
} from "./site-address";

describe("site-address", () => {
  it("country list is unique, upper-case alpha-2, and covers key markets", () => {
    expect(new Set(SITE_ADDRESS_COUNTRIES).size).toBe(
      SITE_ADDRESS_COUNTRIES.length,
    );
    for (const c of SITE_ADDRESS_COUNTRIES) expect(c).toMatch(/^[A-Z]{2}$/);
    for (const c of [
      "ES",
      "FI",
      "GR",
      "IT",
      "HR",
      "PT",
      "GB",
      "CH",
      "NO",
      "IS",
      "TR",
    ])
      expect(isSiteAddressCountry(c)).toBe(true);
    expect(isSiteAddressCountry("es")).toBe(false);
    expect(isSiteAddressCountry("XX")).toBe(false);
    expect(isSiteAddressCountry(null)).toBe(false);
  });

  it("displayable needs trimmed street and city", () => {
    expect(isDisplayableAddress({ street: "Calle 1", city: "Tarifa" })).toBe(
      true,
    );
    expect(isDisplayableAddress({ street: "  ", city: "Tarifa" })).toBe(false);
    expect(isDisplayableAddress({ street: "Calle 1", city: null })).toBe(false);
    expect(isDisplayableAddress({})).toBe(false);
  });

  it("complete also needs a valid country", () => {
    const base = { street: "Calle 1", city: "Tarifa" };
    expect(isCompleteAddress({ ...base, country: "ES" })).toBe(true);
    expect(isCompleteAddress({ ...base, country: " ES " })).toBe(true);
    expect(isCompleteAddress({ ...base, country: "XX" })).toBe(false);
    expect(isCompleteAddress({ ...base })).toBe(false);
  });

  it("formats lines, trimming and skipping blanks", () => {
    expect(
      formatSiteAddress(
        {
          street: " Calle 1 ",
          postalCode: " 11380 ",
          city: " Tarifa ",
          country: "ES",
        },
        { countryName: "Spain" },
      ),
    ).toEqual(["Calle 1", "11380 Tarifa", "Spain"]);
    expect(
      formatSiteAddress({
        street: "Calle 1",
        postalCode: "  ",
        city: "Tarifa",
      }),
    ).toEqual(["Calle 1", "Tarifa"]);
    expect(
      formatSiteAddress({ street: "", city: null, postalCode: null }),
    ).toEqual([]);
    expect(formatSiteAddress({ street: "X" }, { countryName: "  " })).toEqual([
      "X",
    ]);
  });
});
