---
parent: 037-consumer-site-polish
title: P3b design — venue photo gallery, postal address, wider amenities
created: 2026-12-28
---

# P3b design (Plan agent, 2026-12-28; founder delegated the defaults)

One additive migration; data first, then partner and user in parallel.

## Findings that shape it

- `services` vocabulary is duplicated, no shared constant: partner `content/view.tsx` and
  `create/step-content.tsx` (`ALL_SERVICES`), assistant `lib/assistant/proposals/handlers/site-fields.ts`
  (`SERVICE_VALUES` → tool enum in `tools/propose.ts`), user `app/sites/venue-content.ts`
  (`AMENITY_KEYS`), and `serviceIcons` maps in user `sites/view.tsx`, `sites/[id]/view.tsx`, partner
  `brand/view.tsx`. The server (`saveContentFields`) does not validate membership.
- Three compact renderers draw an empty box for an unknown key (user list cards, branded header,
  partner brand preview) — guard them before any new key can be saved.
- Partner content view filters unknown keys on load and saves the filtered list, so OLDER code on
  `test` (shared DB) strips new keys on a content save there. Accepted (test data only).
- Manual cover upload posts the file through a server action with no `serverActions.bodySizeLimit`
  set (Next default 1 MB) — unconfirmed in a browser; confirm before building the gallery on it.
  It also stores the file untouched (EXIF/GPS, SVG/GIF allowed). The assistant path already resizes
  and re-encodes (`lib/assistant/image-process.ts` `processPlacedImage`).
- No blob is deleted on replace or site delete today. `assistant.*` views list explicit columns, so
  new columns / a new table do not affect them. No carousel code or dependency exists in apps/user.
- `PartnerAccount.address/city/postalCode/country` is the legal entity, NOT the venue — never
  prefill the venue address from it, nor from Google (terms).

## Design

**Gallery.** `Site.image` stays the cover (12+ readers, discovery SQL). New table `SiteImage`
(`@@map("site_image")`: id, siteId FK cascade, url, width, height, position, alt, createdAt; index
on siteId+position) holds EXTRA photos only; gallery = `[cover, ...images by position]`. Max 12
extras (count check in the action). Partner: immediate actions `addGalleryImage` /
`removeGalleryImage` / `reorderGalleryImages` in `content-actions.ts` (owner check, every writer
scoped by siteId, reorder requires the exact id set), JPEG/PNG/WebP only, reuse `processPlacedImage`
(2400 px, metadata stripped), blob path `sites/{siteId}/gallery/{uuid}.{ext}`, best-effort `del`
only under that prefix; browser-side downscale + `bodySizeLimit: '4mb'`; move-left/right buttons, no
drag lib, no "make cover". Outside the debounced save / `reconcileFields`. User:
`components/site/VenueGallery.tsx`, CSS scroll-snap, all slides in server HTML, fixed 3:2,
prev/next + counter as enhancement, carousel a11y roles; one image renders exactly as today;
standard page only. JSON-LD `image` array, up to 4 OG images.

**Address.** Four nullable columns on `Site`: `addressStreet`, `addressPostalCode`, `addressCity`,
`addressCountry` (ISO alpha-2). Partner Content tab, plain inputs + country select, inside the
debounced save; in `saveContentFields` the address keys are OPTIONAL (absent = untouched, empty =
NULL) because the assistant handler and `validator-parity.test.ts` call it without them. Caps:
street 200, postal 20, city 100. `@repo/data/site-address` (client-safe): country list,
`formatSiteAddress`, `isCompleteAddress`. Show when street+city; JSON-LD `PostalAddress` when
street+city+country. Not part of readiness or discoverability.

**Amenities.** Keep `services String[]`. `@repo/data/site-amenities` (client-safe): ordered
`AMENITY_KEYS`, `isAmenityKey`, `normalizeAmenities` (dedupe, drop unknown, canonical order). Keys:
existing `wc`, `food`, `drinks`, `rental` + `restaurant`, `bar`, `showers`, `changing_rooms`,
`wifi`, `parking`, `accessible`, `lifeguard`, `kids_area`, `pool`, `music`, `massage`, `towels`
(`spa` stays OUT: `propose.test.ts` uses it as the unknown value). Icons/labels per app as
`Record<AmenityKey, …>`. Server rejects unknown keys and stores the normalised list. Compact
renderers show at most four known icons. Assistant: `SERVICE_VALUES` re-exports the keys; update
`get_content` description and `knowledge/site-tabs.md`.

## Tasks

- **T1 data-dev:** migration `site_gallery_address` (table + 4 columns), the two modules + tests +
  package exports, `siteImage` delegate in the user/partner Prisma mocks.
- **T2 partner-dev** (after T1): T2a amenities, T2b address, T2c gallery; browser check on :3001.
- **T3 user-dev** (after T1, parallel): amenities + guards, address + JSON-LD, gallery + OG.
- **T4:** joint check partner → user, `/review`.

## Later (not in P3b)

Assistant gallery target and address proposal; "make cover", lightbox, alt-text editing; gallery
on branded pages / create wizard; orphan-blob cleanup; EXIF strip for the manual cover upload;
amenity filters + GIN index (P5); JSON-LD `amenityFeature`.
