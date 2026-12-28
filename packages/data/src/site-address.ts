/**
 * Venue postal address helpers — pure and client-safe (no imports). Track 037 P3b.
 * The VENUE's address typed by the partner (`Site.address*`); never from Google Places or
 * `PartnerAccount`. Country names are localised by the apps via `Intl.DisplayNames`.
 */
export const SITE_ADDRESS_STREET_MAX = 200;
export const SITE_ADDRESS_POSTAL_CODE_MAX = 20;
export const SITE_ADDRESS_CITY_MAX = 100;

/** ISO 3166-1 alpha-2: EEA (EU + IS, LI, NO), UK, CH and common beach destinations. */
export const SITE_ADDRESS_COUNTRIES = [
  // EU
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
  // EEA non-EU, UK, CH
  "IS",
  "LI",
  "NO",
  "GB",
  "CH",
  // Mediterranean / Balkans / other beach destinations
  "AL",
  "BA",
  "ME",
  "MK",
  "RS",
  "TR",
  "MC",
  "SM",
  "AD",
  "GI",
  "EG",
  "MA",
  "TN",
  "DZ",
  "IL",
  "LB",
  "JO",
  "AE",
  "OM",
  "MV",
  "TH",
  "ID",
  "MX",
  "US",
  "CA",
  "BR",
  "AU",
  "ZA",
  "CV",
  "DO",
  "JM",
  "BS",
] as const;

export type SiteAddressCountry = (typeof SITE_ADDRESS_COUNTRIES)[number];

export function isSiteAddressCountry(
  value: unknown,
): value is SiteAddressCountry {
  return (
    typeof value === "string" &&
    (SITE_ADDRESS_COUNTRIES as readonly string[]).includes(value)
  );
}

export type SiteAddress = {
  street?: string | null;
  postalCode?: string | null;
  city?: string | null;
  country?: string | null;
};

function clean(v: string | null | undefined): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Enough to show on the venue page: street + city. */
export function isDisplayableAddress(address: SiteAddress): boolean {
  return clean(address.street) !== "" && clean(address.city) !== "";
}

/** Enough for schema.org PostalAddress: street + city + a valid country code. */
export function isCompleteAddress(address: SiteAddress): boolean {
  return (
    isDisplayableAddress(address) &&
    isSiteAddressCountry(clean(address.country))
  );
}

/** Lines: street; "postalCode city"; country name (only when given). Blanks are skipped. */
export function formatSiteAddress(
  address: SiteAddress,
  options: { countryName?: string } = {},
): string[] {
  const lines: string[] = [];
  const street = clean(address.street);
  if (street) lines.push(street);
  const cityLine = [clean(address.postalCode), clean(address.city)]
    .filter(Boolean)
    .join(" ");
  if (cityLine) lines.push(cityLine);
  const country = clean(options.countryName);
  if (country) lines.push(country);
  return lines;
}
