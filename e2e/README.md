# E2E layer (`@repo/e2e`)

Durable, browser-driven end-to-end suite for the Sunbnb apps, on [Playwright](https://playwright.dev).
This is the standing counterpart to the **`verifier-sunbnb`** skill (`.claude/skills/verifier-sunbnb/`),
which is the *ad-hoc* agent recipe for the same thing — same mechanics (mkcert HTTPS, cookie
dismiss, manage-grid driving), but here they live in config + fixtures and run under a real test
runner with assertions, retries, traces, and an HTML report.

## ⚠️ Excluded from automated runs — by design

This layer is **manual / on-demand only**. It is **not** part of `npm run test` /
`npm run test:integration`, **not** in CI, the `.githooks/pre-push` hook, or the
`promote-to-test.sh` / `deploy-to-production.sh` scripts.

The mechanism: `turbo test` and `turbo run test:integration` only execute tasks **named** `test`
/ `test:integration` in a workspace's `package.json`. This package defines **neither** — only
`e2e*` scripts — and `turbo.json` has **no** `e2e` task. So turbo can never pick it up. The only
way to run it is an explicit `npm run e2e:*`.

**Do not "helpfully" wire this into CI or the deploy scripts** without a deliberate decision — the
exclusion is the point (these tests need a running app + Docker Postgres and are slower/heavier
than the unit/integration spine).

## Two modes, provider × order-type projects (track 036)

`NEXT_PUBLIC_DEMO_MODE` is compile-time and short-circuits every payment provider, so the suite
runs as two separate passes, each booting its own servers:

| `E2E_MODE` | Projects (`tests/<project>/`) | Workers |
|---|---|---|
| `demo` (default) | `smoke`, `demo`, `free`, `cash` | 2 |
| `live` | `viva`, `card-present` (2) · `mollie`, `stripe`, `failures` (1) | as shown |

A project is a directory; a directory that does not exist yet just has no tests (today: `smoke`,
`demo`, `free`, `cash`). Criticality is the `@critical` tag. The old `tests/layer-N/` scaffolds
(`test.fixme` placeholders, [LAYERS.md](./LAYERS.md)) belong to no project and are not run; they
are folded into this grouping as the track proceeds.

## Run it

```bash
cd e2e
npm run e2e:demo            # demo pass (smoke + demo + free + cash)
npm run e2e:live            # live pass (real provider test modes + the Viva stub)
npm run e2e:all             # demo, then live
npm run e2e:critical        # @critical tests, demo mode
npm run e2e:smoke           # boot smoke only
E2E_MODE=demo npx playwright test --project=demo     # one project
npm run e2e:headed / :ui / :report
```

**Stop your dev servers first.** Playwright boots the user app (:3002) AND the partner app (:3001,
plus its :3011 mobile listener) itself, with the mode's env overlay on top of each app's
`.env.local`:

```bash
lsof -ti:3001,3002,3011 | xargs kill
```

A run with something already listening on those ports fails at start. `E2E_REUSE=1` reuses running
servers instead, but only if they were started through the same overlay — global setup reads the
`X-E2E-Mode` response header (added by both `next.config.mjs` only when `E2E_MODE` is set) and
aborts on a missing header or another mode:

```bash
cd apps/user && bash -c "set -a; source .env.local; source ../../e2e/env/demo.env; set +a; node server.js"
```

### What the harness does around a run

- **`env/demo.env`, `env/live.env`** — committed overlays, dummy values only: the demo flag,
  `VIVA_MODE=stub`, dummy cron / reconcile / Stripe-webhook secrets, `EMAIL_OUTBOX_FILE`. Real
  provider prerequisites (from P1b) go in the gitignored `e2e/.env.e2e.local`.
- **`global-setup.ts`** — dev DB reachable → mode probe on both apps → sweep leftovers → upsert the
  persistent e2e partner(s) → empty the email outbox → warm up the heavy routes (Turbopack's
  first compile is not charged to a test). **`global-teardown.ts`** sweeps again (`E2E_KEEP=1`
  keeps the rows of a failed run).
- **Dev database, self-cleaning.** The suite runs on the developer's local dev DB (never
  `sunbnb_test`). It only creates rows whose ids start with `ce2e` (25 chars, CUID-shaped —
  `support/ids.ts`) and guest users `@e2e.sunbnb.invalid`, and only deletes those
  (`support/sweep.ts`; never TRUNCATE). The e2e partner rows (`ce2e0partner0…`, emails
  `@partner.e2e.sunbnb.invalid`) are persistent and never swept. Sweeping e2e invoices leaves
  gaps in the dev PLATFORM invoice numbering.
- **Email outbox.** With `EMAIL_OUTBOX_FILE` set (non-production only) `packages/data/src/email.ts`
  appends `{ to, subject, at }` JSONL to `e2e/.outbox/emails.jsonl` instead of sending.

### Prerequisites

- **Chromium browser binary** — install once per machine (same build the verifier skill uses):
  ```bash
  npx -y playwright@1.64.0 install chromium
  ```
- **Docker Postgres** up (`sunbnb-postgres`, `localhost:5432/postgres`) with the plan rows seeded
  (a `SubscriptionPlan` with tier `PRO`) and a `Settings` row; `apps/user/.env.local` and
  `apps/partner/.env.local` present.

## Layout

```
playwright.config.ts   # E2E_MODE → projects; webServer array (user + partner) with the overlay
global-setup.ts        # DB check, mode probe, sweep, persistent partners, outbox reset, warm-up
global-teardown.ts     # sweep
env/{demo,live}.env    # committed env overlays (no real secrets)
fixtures.ts            # custom `test`/`expect` — auto cookie-dismiss + uncaught-error collector
support/
  env.ts               # mode, app URLs, overlay parser, outbox path
  prisma.ts            # PrismaClient bound to the dev DB (not @repo/data); db.ts = raw psql()
  ids.ts               # e2eId() / guestEmail()
  seed.ts              # seedPartner, seedSite({ provider, paid, price, fee, code, slug, features, fees… }),
                       # seedSeats, seedProducts, seedRentalItems, seedRestaurant (tables, menu, hours,
                       # deposit), seedReservation, seedEmployee, seedManageToken
  sweep.ts             # FK-safe delete of everything the suite created (rewinds the Veri*factu head)
  auth.ts              # withAnonId (localStorage `sunbnb-anonId`), signInGuest (credentials)
  booking.ts           # consumer booking-funnel driver (/sites/[id], /s/[slug])
  pos.ts               # QR / POS pages driver + `hydrated()` (wait for React before a first click)
  dine.ts              # dine-in table page driver (placeRound)
  manage.ts            # partner manage grid: openManage, tapSeat, presetWorker, openRentOut, …
  cron.ts              # runReconcile, runCleanup (GLOBAL + destructive), backdate
  outbox.ts            # read the JSONL email outbox
  invariants.ts        # assertSettled(payable), assertNoOrphans(siteId), public availability reads
tests/
  smoke.spec.ts             # user app boots and renders
  free/sunbed-web.spec.ts   # pay-at-the-venue one-day booking
  demo/sunbed-web.spec.ts   # paid demo booking: venue price + fee, one / two seats, signed-in
  demo/sunbed-qr.spec.ts    # /q/[site], /q/[site]/[unit], legacy /sites/[id]/pos[/itemId], /s/[slug]
  demo/fnb-order.spec.ts    # F&B from /reservations/[id]: its own payment, its own fee
  demo/dine-in-tab.spec.ts  # /tables/[tableId]: two rounds, Close & pay, receipt; legacy dine alias
  demo/rental.spec.ts       # two rental items in one payment: fee once (lowest-id booking), stock
  demo/table-deposit.spec.ts# /sites/[id]/table with a deposit → held; no fee, no invoice
  demo/collect.spec.ts      # manage grid: walk-in → Card (QR) collect (sunbed; rental = expected fail)
  demo/recovery.spec.ts     # reconcile finishes a paid reservation whose confirmation never ran
  demo/refund.spec.ts       # fixme — see the file
  cash/walk-in.spec.ts      # manage grid cash walk-in; refund (till void + credit note)
  cash/rental.spec.ts       # cash walk-in rental
  cash/tab.spec.ts          # staff settle a dine-in tab in cash (kitchen screen)
```

`assertSettled` kinds: `reservation`, `order`, `rental-group`, `tab` (paid / cash), `table-deposit`,
`cash-reservation`, `cash-rental`. Which payables email a confirmation: sunbed booking ("Booking
Confirmed", only when the booking has a guest address — QR/POS and staff walk-ins have none), rental
group ("Equipment Rental Confirmed", one per group), table booking ("Reservation confirmed at …");
F&B orders and dine-in tabs send none. Cash sales: one un-voided `till_entry` + a PARTNER receipt,
never a PLATFORM invoice (a cash TAB has no till entry — `till_entry` has no tab column).

Expected failures (`test.fail()`, each with the file:line of the product gap in the spec): the
canonical seat QR cannot book, the POS pay step hides the fee, the demo walk-in rental collect skips
the fee snapshot. They flip to "unexpectedly passed" when the product is fixed — remove the marker then.

Two harness mechanics worth knowing: (1) pages are server-rendered, so a button is clickable before
React attached its handler — wait with `hydrated(locator)` before the first click on a page;
(2) `next dev` mounts a dev-tools overlay (`<nextjs-portal>`) that intercepts clicks in the
bottom-left corner — `fixtures.ts` hides it.

Specs import `test` / `expect` from `../../fixtures`, **not** from `@playwright/test` directly, so
every test gets the cookie-banner dismiss and the `pageErrors` collector for free. **Every spec
that creates a payable ends in `assertSettled`** (status, payment ref, invoices, availability
through the public route and exactly one confirmation email must agree).

## Growing the suite

One spec file per order type inside a project (`sunbed-web`, `sunbed-qr`, `fnb-order`,
`dine-in-tab`, `rental`, `table-deposit`, `refund`); the matrix and the failure tests are in
`.claude/tracks/036-payment-reliability-e2e.md`. Seed through `support/seed.ts` (add builders
there, with `e2eId()` ids, and their rows to `support/sweep.ts`), extend the `assertSettled` union
for a new payable kind, and keep page selectors in a `support/` driver. Surface mechanics come from
the **`verifier-sunbnb`** skill. If the product does not do what a test should assert, mark it
`test.fail()` / `test.fixme` with the file:line — do not bend the assertion.
