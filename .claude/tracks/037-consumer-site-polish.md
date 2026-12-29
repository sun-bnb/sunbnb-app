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

- **Next action:** founder review of test.sunbnb.app — P1–P4 and the demo content are on test
  (promoted 2026-12-28). Then decide the open items below; item 5 (discovery sort/filters) still
  needs discussion and item 6 is the backlog. Demo content (test DB only): 9 active venues got
  amenities, address, Google place ID, 53 gallery photos, 23 menu items (Brisa Marina, La Playa
  Digital), 9 rental items, sensible opening hours; sources in `037-demo-photo-credits.md`. The
  throwaway scripts that built it were in the session scratchpad and are not in the repo.
- **Open with the founder:** (1) published cancellation policy says no refund within 24h, but
  `cancelReservation` / `user.cancel` apply no time check, and the user app has no guest-facing
  cancel button for sunbed reservations; venue page and FAQ repeat the policy wording. (2)
  Maps-project decision below (needs the Google account that owns the current Maps key) — until
  then the Google rating renders nothing. (3) `/reservations/[id]/pass` (QR pass) is not linked
  from the UI. (4) `/tos` says the operator is registered in Finland while Settings name Sunbnb
  España SL. (5) The cover upload still posts the raw file (EXIF kept) and has no error state.
  (6) All new ES/FI copy is first-pass. (7) Check `https://test.sunbnb.app/robots.txt` says
  `Disallow: /`.
- **P2 state (2026-12-28): built, committed (303d6317, 0aedc18f).** Root cause of the empty pages: `app/app.tsx`
  kept the page in state filled by an effect, so NO route had content in server HTML. Now
  `chromeForPath` (`app/app-chrome.ts`) picks the wrapper during render and the server session is
  passed to `SessionProvider`. Plus `app/seo/*` (`isIndexable` = `NEXT_PUBLIC_APP_ENV` production
  AND host sunbnb.app), `app/robots.ts`, `app/sitemap.ts` (shares `DISCOVERABLE_SITE_CONDITION`
  with `searchSites`), canonical `/sites/{slug||id}` (branded `/s/{slug}` canonicalises to it),
  `LocalBusiness` + `BreadcrumbList` JSON-LD on venue pages, `WebSite` + `Organization` on home,
  title template `%s | Sunbnb`. Verified on a local dev server in normal and production-like env
  (`VERCEL_ENV=production NEXT_PUBLIC_APP_URL=https://sunbnb.app`): robots, sitemap (9 URLs),
  canonical, JSON-LD and page text all in server HTML; 11 routes hydrate cleanly. Not exercised:
  impersonation end to end.
- **P1 state (2026-12-28): steps 2–5 built, uncommitted.** Data: migration
  `20261228083036_add_site_google_place_id` (local + sunbnb_test only) and
  `@repo/data/google-place-id` (`isGooglePlaceId`). Partner: `setGooglePlaceId` action + "Google
  listing" block in `sites/[id]/general/view.tsx`, `autocomplete-classic.tsx` extended
  (`onPlaceIdSelect`, `biasCenter`); unverified in a browser — `includedPrimaryTypes =
  ['establishment']` may be rejected, fall back to unrestricted. User:
  `components/site/GoogleRating.tsx` on `sites/[id]/view.tsx` (not on branded pages), verified in a
  browser against the new project's key with a test place ID on local Brisa Marina (since cleared).
- **Rating = our own line from a stored snapshot (founder decision 2026-12-28, supersedes the
  Places UI Kit choice and every UI-Kit / frame note below).** The kit could not be laid out
  compactly (empty button row, its own dialog), so the founder chose mysunbed's approach knowing
  the terms risk (no grant to store `rating` / `userRatingCount`; EEA limits on showing Places
  content near a map). `Site.googleRating*` columns (`20261228153348_site_google_rating_snapshot`),
  `@repo/data/google-rating`, `apps/user/service/googleRatingService.ts` (venue page refreshes a
  snapshot older than a day via `after()`; server key `GOOGLE_MAPS_API_KEY`, Place Details
  `rating,userRatingCount`), `components/site/GoogleRatingLine.tsx` on the venue meta row and the
  `/sites` cards. The frame, `GoogleRating.tsx` and the `/frames` rules are deleted;
  `NEXT_PUBLIC_GOOGLE_PLACES_UI_KIT_KEY` (Vercel Preview + Production, `.env.local`) is unused.
  Still never feed it into `AggregateRating` JSON-LD. First visit after a place ID is set shows no
  rating; the next one does.
- **Rating key (2026-12-28, historical — frame removed the same day):** the rating now renders in a same-origin frame,
  `apps/user/app/frames/google-rating/route.ts` (+ `frame-html.ts`), which loads Maps with
  `NEXT_PUBLIC_GOOGLE_PLACES_UI_KIT_KEY` (the `sunbnb-519108` key; falls back to the map key).
  `GoogleRating.tsx` embeds it and listens for a `sunbnb:google-rating` postMessage (loaded +
  height / failed). The venue page keeps the old map key and map style untouched. The env var is
  set in `apps/user/.env.local` and on Vercel for Preview (all branches); NOT on Production — set
  it there before the rating can show on sunbnb.app. The project that owns the old map key is in a
  Google account not signed in to the founder's Chrome; `sunbnb-447011` (refactory.fi account) is
  NOT it — Places UI Kit + EEA terms were enabled there by mistake, harmless, no traffic.
- **Key/project decision (superseded by the frame above):** the venue page loads Maps once, with one key, and the maps use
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

- **P1 Google rating** — *built + committed 2026-12-28; live render waits on the Maps-project decision*
  1. Spike the Places UI Kit (above).
  2. Data: nullable `Site.googlePlaceId` (`google_place_id`), additive migration; `migrate:test`
     before pushing `main`.
  3. Partner: "Google listing" picker in `sites/[id]/general`, owner-checked server action, place-ID
     format validation, "View on Google Maps" confirmation link.
  4. User: rating on the venue page header only; nothing when no place ID; not in map popups, not
     next to the sunbed map.
  5. Targeted unit tests (save action, validation).
- **P2 SEO basics** — *done 2026-12-28 (committed, not pushed)*. Live check 2026-12-28: `sunbnb.app/` returns only
  the `<title>` as text, no JSON-LD, `/sitemap.xml` and `/robots.txt` are 404. Scope: `sitemap.ts`,
  `robots.ts`, canonical URLs, `LocalBusiness` / `BreadcrumbList` JSON-LD on venue pages, check that
  venue pages server-render their content.
- **P3 Richer venue page** — *done 2026-12-28: P3a b50a4c61; P3b d8607d16 (data), d24d215a (user), 2e758ef4 (partner)*. Photo gallery, labelled amenities, address + directions
  link, cancellation / weather policy before booking, menu preview (today only after booking),
  share button, footer on the venue page.
- **P4 Trust layer** — *done 2026-12-28 (f043e201)*. FAQ and contact pages, full footer everywhere, "booked N times"
  from our own reservations. No testimonials or user counters until the numbers are real.
- **P5 Discovery** — *deferred, needs discussion*. Sort (distance / price), amenity filters,
  "available on date" filter using real per-sunbed availability.
- **P6 Later** — *backlog, only pays off with more venues*. City landing pages, Apple / Google
  Wallet passes, own post-visit reviews (unlocks card ratings + `AggregateRating`), newsletter, blog.

## Log

- 2026-12-28 — Promoted to test. Demo content written to the test DB. Found on test: venue
  opening hours were formatted in the runtime zone although stored as UTC wall-clock times, so
  server HTML and browser disagreed (React #418) for any visitor outside UTC; fixed with
  `formatWallClockTime`. `Reservation.tsx` / `SunbedSelection.tsx` still read those hours with
  local `getHours()` (hour-mode windows shift by the viewer's offset) — not fixed.
- 2026-12-28 — P3 and P4 built, browser-checked per surface and committed; founder asked to push,
  promote to test and then build demo content.
- 2026-12-28 — P1 built and committed (7fb951c4, 7e2de91b, b5ac82af, 26e99894). P2 built and
  verified locally.
- 2026-12-28 — Track created from a brainstorm. Surveyed mysunbed.com and inventoried `apps/user`;
  read Google's Places policies, EEA service terms and pricing. Founder chose option A (UI Kit,
  venue page only), point-by-point order, P5 deferred, P6 backlog. No code changed.

## Open decisions

- Next.js security upgrade: RESOLVED 2026-12-29. All four web apps moved to Next.js 16.5.3 and
  React 19.3.1 (one hoisted install, so one lockfile step); no code changes were needed.

- Is the Google Cloud billing account on an EEA address? (Changes how risky option B would be if
  the kit disappoints; does not affect option A.)
- P1: if the UI Kit cannot be made to fit the venue header, accept the option C link or revisit B.

## Links

- Competitor reference: https://mysunbed.com/en/ (venue example `/en/france/nice/castel-plage/`)
- Google: Places policies `developers.google.com/maps/documentation/places/web-service/policies`;
  EEA terms `cloud.google.com/terms/maps-platform/eea/maps-service-terms`; EEA permitted uses
  `cloud.google.com/terms/maps-platform/eea-places-api-permitted-uses`
