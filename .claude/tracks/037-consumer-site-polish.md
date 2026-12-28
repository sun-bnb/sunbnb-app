---
id: 037-consumer-site-polish
title: Consumer site polish — Google rating, SEO basics, richer venue page, trust layer
status: active
created: 2026-12-28
updated: 2026-12-28
worktree: null
---

## Goal

Make the consumer site (`apps/user`, sunbnb.app) look professional and complete around the booking
flow, which is already the strong part. Reference competitor: mysunbed.com (surveyed 2026-12-28:
home, Nice city listing, Castel Plage venue page).

What they have that we lack: a Google rating + review count on every card and venue page, booking
counts and badges, labelled facilities, address + directions, venue rules, share, FAQ / about /
contact, server-rendered text with JSON-LD (`LocalBusiness`, `FAQPage`, `BreadcrumbList`), per-city
URLs, wallet passes. What we keep as the centrepiece: picking the exact sunbed on a map; their venue
page stops at "Select your date".

Founder decisions (2026-12-28):

- **Work point by point**, in roadmap order; do not start a step before the previous one is settled.
- **Google rating = Places UI Kit component on the venue page only** (option A). List cards carry
  no rating until we have our own reviews. Fallback if the kit is too rigid: a plain "See reviews on
  Google Maps" link built from the stored place ID (option C).
- **Rejected: fetching `rating` / `userRatingCount` and rendering our own stars** (option B, what
  mysunbed does with a stored `googleReviewSnapshot`). Best look, but see the terms below.
- Discovery filters/sort (P5) are deferred: needs more discussion. P6 is backlog.

Google terms that drove the rating decision (read 2026-12-28, not legal advice):

- A place ID may be stored indefinitely; refresh if older than 12 months (IDs-only Place Details
  request, free).
- No page grants storing `rating` / `userRatingCount`; only lat/lng may be cached (30 days).
- EEA billing accounts (EEA Maps Service Specific Terms §15): Places content other than lat, lng
  and place_id may be used only for nine listed permitted uses (a venue-rating marketplace is not
  one) and never "on, next to, or visually associated with any map, including a Google Map".
  §15.3 exempts the **Places UI Kit** from both restrictions.
- `rating` / `userRatingCount` bill as Place Details Enterprise: $20 per 1,000 after 1,000 free a month.
- Attribution for any Google content: "Google Maps" logo or text (not localized, `translate="no"`),
  in the same visual container, not mixed with other sources.
- Google ratings must not feed our own `AggregateRating` JSON-LD (third-party-sourced ratings are
  not eligible for review snippets — from memory, re-verify in P2). That markup waits for own reviews.

## Resume here

- **Next action:** founder decides which Cloud project the user app loads Maps from (below), then
  browser-verify the partner "Google listing" picker (never run in a browser), commit P1, and run
  `cd packages/data && npm run migrate:test` before any push of `main`.
- **P1 state (2026-12-28): steps 2–5 built, uncommitted.** Data: migration
  `20261228083036_add_site_google_place_id` (local + sunbnb_test only) and
  `@repo/data/google-place-id` (`isGooglePlaceId`). Partner: `setGooglePlaceId` action + "Google
  listing" block in `sites/[id]/general/view.tsx`, `autocomplete-classic.tsx` extended
  (`onPlaceIdSelect`, `biasCenter`); unverified in a browser — `includedPrimaryTypes =
  ['establishment']` may be rejected, fall back to unrestricted. User:
  `components/site/GoogleRating.tsx` on `sites/[id]/view.tsx` (not on branded pages), verified in a
  browser against the new project's key with a test place ID on local Brisa Marina (since cleared).
- **Key/project decision (open):** the venue page loads Maps once, with one key, and the maps use
  map ID `7a0196a7ba317ea5`, which belongs to the OLD Cloud project. Either enable Places UI Kit on
  the old project (recommended; nothing in the app changes) or move the user app to `sunbnb-519108`
  (recreate the map ID + style, change `mapId` in `app/sites/view.tsx` and
  `components/reservation/SunbedSelection.tsx`, swap `NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY` locally
  and in Vercel). Until then the component renders nothing (fail-soft on `gmp-error`).
- **Gotchas found while verifying:** (1) build `gmp-*` elements with the DOM API + attributes —
  React 19 sets custom-element props as properties and `orientation="horizontal"` throws
  `InvalidValueError` into the page error boundary; (2) if the key's project lacks Maps JavaScript
  API, any `Map` on the page raises `ApiNotActivatedMapError` and the UI Kit element then fails with
  an opaque "reading 'li'" network error; (3) API enablement takes 1–2 minutes to propagate;
  (4) `npm run dev` in apps/user exits once on a Next.js security-upgrade notice — run it again.
- **Spike result (2026-12-28): option A works.** `gmp-place-rating` renders "4.4 ★ (4,871)" (count
  included, links to Google) plus the "Google Maps" attribution, from a bare place ID. Without
  `gmp-place-content-config` the name is hidden but an empty row and an "open in Maps" button
  remain; block is ~105px high, min 180px wide — layout tuning (hide the button, tighten spacing)
  is implementation work. The existing `NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY` loads Maps fine but its
  project (in a Google account we could not reach from the founder's Chrome profile) does not have
  Places UI Kit enabled. So a **new Cloud project "Sunbnb" (`sunbnb-519108`)** was created in the
  founder's signed-in account, EEA terms accepted by the founder, Places UI Kit enabled, and its
  auto-created "Maps Platform API Key" restricted to HTTP referrers `https://sunbnb.app/*`,
  `https://*.sunbnb.app/*`, `https://local.sunbnb.app:3001/*`, `:3002/*` (API list: the 32 Maps
  APIs Google preselected). The key is NOT in any `.env` yet. Open: no billing account was asked
  for — check before production; Vercel preview hosts (`*.vercel.app`) are not in the referrer list.
  Maps JavaScript API was later enabled on `sunbnb-519108` too (needed for the in-app check).
- **Docs findings (2026-12-28):**
  ```html
  <gmp-place-details-compact orientation="horizontal">
    <gmp-place-details-place-request place="ChIJ..."></gmp-place-details-place-request>
    <gmp-place-rating></gmp-place-rating>
    <gmp-place-attribution light-scheme-color="gray" dark-scheme-color="white"></gmp-place-attribution>
  </gmp-place-details-compact>
  ```
  Only included child elements render, so omitting `gmp-place-name` / `gmp-place-media` hides name
  and photo. Attribution always renders (colour black / white / gray only). Width 180–500px
  horizontal, no fixed height, content order fixed. Styling via `--gmp-mat-color-*`,
  `--gmp-mat-font-*`, `border` / `border-radius`, `color-scheme`. Load: Maps JS `v: weekly`,
  `importLibrary('places')`. Price: "Places UI Kit Query" $1 per 1,000 component instantiations,
  10,000 free a month. Unconfirmed from docs: review count shown, referrer-restricted key, a formal
  GA statement, JSX typing / SSR with `@vis.gl/react-google-maps` (render client-side only).
- **Context needed:** `apps/user/app/sites/[id]/page.tsx` + `view.tsx` (venue page; header is where
  the rating goes, away from the sunbed map); `apps/partner/app/sites/[id]/general/view.tsx` (already
  has a Places autocomplete for the location, ~line 374/670 — the Google-listing picker is a separate
  field because the location search may resolve to an address, not the business);
  `apps/user/app/api/places/details/route.ts` (legacy Places endpoint, no field mask; has the
  `PLACE_ID_PATTERN` to reuse).
- **Blocked by:** nothing. Unanswered: whether the Google Cloud billing account has an EEA address
  (option A is compliant either way, so it does not block).

## Roadmap

- **P1 Google rating** — *next*
  1. Spike the Places UI Kit (above).
  2. Data: nullable `Site.googlePlaceId` (`google_place_id`), additive migration; `migrate:test`
     before pushing `main`.
  3. Partner: "Google listing" picker in `sites/[id]/general`, owner-checked server action, place-ID
     format validation, "View on Google Maps" confirmation link.
  4. User: rating on the venue page header only; nothing when no place ID; not in map popups, not
     next to the sunbed map.
  5. Targeted unit tests (save action, validation).
- **P2 SEO basics** — *backlog (next after P1)*. Live check 2026-12-28: `sunbnb.app/` returns only
  the `<title>` as text, no JSON-LD, `/sitemap.xml` and `/robots.txt` are 404. Scope: `sitemap.ts`,
  `robots.ts`, canonical URLs, `LocalBusiness` / `BreadcrumbList` JSON-LD on venue pages, check that
  venue pages server-render their content.
- **P3 Richer venue page** — *backlog*. Photo gallery, labelled amenities, address + directions
  link, cancellation / weather policy before booking, menu preview (today only after booking),
  share button, footer on the venue page.
- **P4 Trust layer** — *backlog*. FAQ and contact pages, full footer everywhere, "booked N times"
  from our own reservations. No testimonials or user counters until the numbers are real.
- **P5 Discovery** — *deferred, needs discussion*. Sort (distance / price), amenity filters,
  "available on date" filter using real per-sunbed availability.
- **P6 Later** — *backlog, only pays off with more venues*. City landing pages, Apple / Google
  Wallet passes, own post-visit reviews (unlocks card ratings + `AggregateRating`), newsletter, blog.

## Log

- 2026-12-28 — Track created from a brainstorm. Surveyed mysunbed.com and inventoried `apps/user`;
  read Google's Places policies, EEA service terms and pricing. Founder chose option A (UI Kit,
  venue page only), point-by-point order, P5 deferred, P6 backlog. No code changed.

## Open decisions

- Is the Google Cloud billing account on an EEA address? (Changes how risky option B would be if
  the kit disappoints; does not affect option A.)
- P1: if the UI Kit cannot be made to fit the venue header, accept the option C link or revisit B.

## Links

- Competitor reference: https://mysunbed.com/en/ (venue example `/en/france/nice/castel-plage/`)
- Google: Places policies `developers.google.com/maps/documentation/places/web-service/policies`;
  EEA terms `cloud.google.com/terms/maps-platform/eea/maps-service-terms`; EEA permitted uses
  `cloud.google.com/terms/maps-platform/eea-places-api-permitted-uses`
