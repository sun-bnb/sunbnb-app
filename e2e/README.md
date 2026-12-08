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
| `live` | `card-present` (2) · `mollie`, `stripe`, `failures` (1) — `viva` only with `E2E_VIVA=1` | as shown |
| `live` + `E2E_ONBOARDING=1` | `onboarding` only (partner app only; `npm run e2e:onboarding`) | 1 |

A project is a directory; a directory that does not exist yet just has no tests (today: `smoke`,
`demo`, `free`, `cash` in demo mode; `viva`, `card-present`, `mollie`, `stripe`, `failures` in live
mode). The online happy paths are written ONCE, rail-generic, in `tests/online/*.ts`;
`tests/viva/`, `tests/mollie/` and `tests/stripe/` hold one thin file per order type that calls
them with the rail. Criticality is the `@critical` tag. The old `tests/layer-N/` scaffolds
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
E2E_VIVA=1 E2E_MODE=live npx playwright test --project=viva --project=card-present   # parked Viva stub rails (opt-in)
E2E_MODE=live npx playwright test --project=mollie                        # the real Mollie test mode
E2E_MODE=live npx playwright test --project=stripe                        # the real Stripe test mode
E2E_VIVA=1 E2E_RAILS=viva npm run e2e:live                                # parked Viva stub only, no real providers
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
  `VIVA_MODE=stub`, dummy cron / reconcile / Stripe-webhook secrets, `EMAIL_OUTBOX_FILE`; live
  adds `VIVA_STUB_AUTO_PAY=false` (the stub checkout waits for the test) and
  `VIVA_STUB_RESOLVE_AFTER_MS=2000` (the terminal stub's approve delay). Real provider
  prerequisites are the persistent provider partners in the dev DB plus the gitignored
  `e2e/.env.e2e.local` — see "Real provider test modes" below.
- **`global-setup.ts`** — dev DB reachable → mode probe on both apps → sweep leftovers → upsert the
  persistent e2e partner(s) of the mode (demo: `demo`; live: `viva`, and — verified, never written —
  every real-provider partner that is connected; a rail that is not ready is reported and skipped) → empty the email outbox → warm up the heavy routes (Turbopack's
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
  seed.ts              # seedPartner('demo' | 'viva' | 'mollie' | 'stripe'), providerPartnerState,
                       # seedSite({ provider, paid, price, fee, code, slug,
                       # features, fees… }), seedSeats, seedProducts, seedRentalItems, seedRestaurant
                       # (tables, menu, hours, deposit), seedReservation, seedEmployee, seedManageToken,
                       # seedVivaTerminal
  sweep.ts             # FK-safe delete of everything the suite created (rewinds the Veri*factu head)
  auth.ts              # withAnonId (localStorage `sunbnb-anonId`), signInGuest (credentials)
  booking.ts           # consumer booking-funnel driver (/sites/[id], /s/[slug]); live: bookAnonymousPaid,
                       # payNowHosted, expectPaidTicket
  rental.ts            # online rental funnel up to "Pay now"
  providers/viva.ts    # Viva Smart Checkout STUB: hosted page (Pay / Fail, with or without the return),
                       # deliverWebhook(orderCode, 1796 | 1798 | 1797), orderCodeOf(vso_ ref)
  providers/terminal.ts# card-present over POST /api/manage/rpc: createWalkIn, collectByCard,
                       # getCollectStatus / pollCollect, cancelCollection, refundReservation
  pos.ts               # QR / POS pages driver + `hydrated()` (wait for React before a first click)
  dine.ts              # dine-in table page driver (placeRound)
  manage.ts            # partner manage grid: openManage, tapSeat, presetWorker, openRentOut, …
  cron.ts              # runReconcile(siteId), runCleanup(siteId), runCollectReconcile(siteId) — all
                       # REQUIRE an e2e site id (`?siteId=` scope); backdate (e2e-owned rows only)
  payables.ts          # the five online payables driven to the pay step / the hosted checkout, per
                       # rail; createCheckouts(context, rail, body, times) — concurrent creates on the
                       # rail's own route; expectProviderCharge
  providers/rail.ts    # RailDriver: one interface per online rail (viva, mollie, stripe); railReadiness(rail);
                       # RAILS = the rails the failure specs loop over (viva, mollie, stripe; inFailureSpecs);
                       # READY_RAILS = every rail that can run here
  providers/mollie.ts  # the real Mollie TEST hosted page (every Mollie selector), webhook delivery
  providers/mollie-api.ts # read a payment / its refunds straight from the Mollie API
  providers/stripe.ts  # the real Stripe TEST Checkout page (every Stripe selector), signed Connect events
  providers/stripe-api.ts # read a Checkout session / its charge on the connected account; expire a session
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
  # ── live mode: online happy paths, one body per order type, run per rail ──
  online/sunbed-web.ts          # Pay → return (+ late webhook); webhook only; return only
  online/sunbed-qr.ts           # /q/[site]/[unit]
  online/fnb-order.ts           # paid order; declined order → payment_failed
  online/dine-in-tab.ts         # two rounds, claim, pay, receipt; the paid screen after the return
  online/rental.ts              # two items, one payment; the anonymous landing page
  online/table-deposit.ts       # deposit held, no fee (no platform cut on the payment), no invoice
  online/refund.ts              # rental "Cancel booking" → full refund, GUEST credit note, stock freed; every online refund
                                # also asserts `assertRefundCreditNotes` (one PARTNER credit note per PARTNER invoice, -R- series,
                                # amounts cancel + the GUEST fee note; support/invariants.ts);
                                # partner refund of an online sunbed booking (real rails only); 1 fixme
  online/qr-collect.ts          # staff "collect by QR" of a cash walk-in (sunbed + rental) on the venue's provider
                                # (mollie + stripe; no viva thin file): paid; failed -> cash again + re-collect; staff abandon
                                # (Stripe closes the session); guest pays after abandon (impossible / refunded)
  online/failure-baseline.ts    # failed / canceled (poll / webhook only), declined-then-retried (Mollie), forged
                                # webhook, duplicate webhook ×3, 3 concurrent webhooks
  viva/<order-type>.spec.ts     # thin: `<fn>('viva')`   — the in-repo Viva stub
  mollie/qr-collect.spec.ts, stripe/qr-collect.spec.ts  # thin: `qrCollectSpecs('<rail>')`
  mollie/<order-type>.spec.ts   # thin: `<fn>('mollie')` — the real Mollie test mode (1 worker, 1 retry)
  stripe/<order-type>.spec.ts   # thin: `<fn>('stripe')` — the real Stripe test mode (1 worker, 1 retry)
  card-present/viva-terminal.spec.ts # approve, decline (…13), never resolves (…14) + cancel, wrong
                                     # terminal, the manage-grid modal (+ expected fail: partner refund)
  card-present/tap-to-pay.spec.ts    # Stripe Tap to Pay server leg on the real test mode (create/cancel/abandon); success = fixme (n/a)
  # ── live mode, `failures` project (1 worker, no retries) — track 036 Part C ──
  failures/cleanup-vs-late-payment.spec.ts # F1/F2: abandoned checkout reaped (baseline); cleanup then a
                                           # late payment (expected fail, G1)
  failures/double-create.spec.ts           # F3: two concurrent creates — reservation, order, rental
                                           # (expected fail, G2); tab 409 (baseline)
  failures/stale-failure.spec.ts           # F4/F5: late failure of a superseded payment (green on Viva)
  failures/terminal-abandoned.spec.ts      # F6: staff never poll (expected fail, G4 — no sweep route)
  failures/webhook-lost.spec.ts            # F16/F18: no return + no webhook → reconcile, 5 kinds × paid /
                                           # failed (expected fail: failed rental, failed deposit — G7)
  failures/late-paid-after-cancel.spec.ts  # F9: canceled rental paid late (expected fail, G6)
  failures/provider-readers.spec.ts        # harness self-test: the "refunded at the provider" reader
```

### The `failures` project

Red-first (track 036): a known gap is a **conditional** `test.fail(<exact observed symptom>, 'Fnn/Gnn: …')`
placed after the act, with the file:line and the observed values in the comment above it; when the
product is fixed the test turns "unexpectedly passed" — remove the marker. Each test prints one
`[Fnn rail] …` line with what it observed. Injected-fault cases that no browser can force (a DB
write failing right after a provider call) are `it.fails` in
`packages/data/src/payment-crash.integration.test.ts`.

- **Scoped cron jobs.** `/api/reservations-cleanup` (partner) and `/api/reconcile` (user) take an
  optional `?siteId=`, honoured only behind their secret; `support/cron.ts` always sends it, so a
  run never touches a developer's rows. Reconcile reaches tabs / table deposits through the
  restaurant's site link — seed restaurants linked to a site.
- **Reading the provider.** The Viva stub store is in the user app's process and has no read
  endpoint: "paid" = the test pressed Pay (`tryPay` is `false` when the page no longer lets the
  guest pay), "refunded" = `orphanRefunded` (a probe row + a reversal event, only for a ref no
  payable holds) or, when a payable holds the ref, a reversal event and that payable's status.
- **Rails.** Specs loop over `RAILS` (`providers/rail.ts`): `viva` always, `mollie` when its
  partner is connected. On a real rail "paid" / "refunded" are direct reads of the provider
  (`RailDriver.read`, `orphanRefunded`). The `failures` specs do not loop over `stripe` yet
  (`inFailureSpecs: false`, P1c part 2); only the `provider-readers` self-test does.

### Provider contract check

`e2e/scripts/provider-contract-check.mjs` is an on-demand / nightly API-only check of the provider
sandboxes (no browser, no dev servers; it talks to the provider TEST APIs and the local dev DB):

```bash
npm run e2e:contract -w @repo/e2e          # sources apps/partner/.env.local itself
# or: set -a; source apps/partner/.env.local; set +a; node e2e/scripts/provider-contract-check.mjs [--only=stripe|mollie]
```

One `PASS` / `FAIL` / `INFO` / `SKIP` line per check, the provider's own message on failure, exit
code 1 when any check fails. Stripe: creates a connected account exactly as `createConnectedAccount`
does (Accounts v2, Stripe-managed risk), reads it back, checks the account-session contract the
product's `createAccountSession` branch relies on, then deletes it; the old platform-liable v1 shape
is an `INFO` line; the e2e partner's account must be healthy. Mollie: the e2e partner's token
(refreshed and written back like the product), profile, onboarding, `creditcard` + `bancontact`, and
an open EUR 1.00 test-mode payment with an `applicationFee` (left to expire). Viva: skipped. The
script mirrors `CONNECT_RESPONSIBILITIES` by hand: change `connect.ts` and the script together.
Refuses a non-test Stripe key; never prints keys or tokens.

### Real provider test modes (`mollie`, `stripe`)

The `mollie` project and the `mollie` leg of `failures` run against the REAL Mollie test mode
(the app uses Mollie test mode whenever its env is not production).

- **Prerequisite — a connected e2e partner.** `e2e/scripts/setup-provider-partners.mjs` creates the
  persistent partners `ce2e0partner0mollie000001` / `ce2e0partner0stripe000001` and reports their
  state (`set -a; source apps/partner/.env.local; set +a; node e2e/scripts/setup-provider-partners.mjs`
  from the repo root). The Mollie OAuth grant needs a human once: sign in to the partner app as
  `mollie@partner.e2e.sunbnb.invalid` (password in `e2e/.env.e2e.local`) and connect at
  `/account/payments`. `sync-local-db.sh` nulls the tokens — reconnect after it.
- **The suite never writes those partners' provider columns.** `seedPartner('mollie' | 'stripe')`
  only verifies the row (`providerPartnerState`: booleans, a token never leaves the DB) and upserts
  the PRO subscription. Sites are created under the partner with `Site.paymentProvider` set; the
  sweep deletes their sites and invoices like any other e2e partner's, never the partner row.
- **No partner, no failure.** `railReadiness('mollie')` is false when the row is missing or not
  connected: every `tests/mollie/*` file is skipped with the reason, `RAILS` leaves the rail out and
  global setup prints one line. `E2E_RAILS=viva` forces that. A partner that looks connected but
  whose token Mollie rejects aborts the run in global setup with the reconnect hint.
- **The hosted page** (all selectors and the full description in `support/providers/mollie.ts`):
  the create routes return `https://www.mollie.com/checkout/select-method/<id>` — `<id>` is the
  payment id without `tr_`. The driver picks **Bancontact**, which goes straight to the test-mode
  status picker (radios `final_state` = open / paid / failed / canceled / expired, then
  "Continue"); Card would ask for card data, iDEAL for a bank first.
  - **Paid** is final and redirects the browser to the payment's `redirectUrl`.
  - **failed / canceled / expired on the picker are NOT final**: Mollie puts the guest back on the
    method list and the payment stays `open` (`declineAndStay`). A final `failed` / `expired`
    cannot be produced from the hosted page.
  - The one final non-paid outcome a guest can produce is backing out — **"‹ Previous page" on
    the method list → `canceled`**, and the browser is redirected to the `redirectUrl` too. That
    is `RailDriver.fail` on this rail (the product treats canceled / failed / expired alike).
  - `{ returns: false }` (the guest never comes back): the redirect is a hop of a form POST, which
    Playwright cannot route, so the driver sends the POST itself without following the redirect
    and hands the browser a blank page.
  - A hosted payment **expires 15 minutes after creation** and **cannot be canceled through the
    API** (`isCancelable: false`): the 15-minute cleanup skips a booking whose payment Mollie
    still reports open and reaps it on a later run (`openCheckoutSurvivesCleanup`); "the product
    closed the checkout" never happens on this rail — a payment for something no longer payable
    is taken and refunded automatically.
- **Webhooks are delivered by the test** (Mollie cannot reach `local.sunbnb.app`): a form POST
  `id=tr_…` to `/api/webhooks/mollie`. The handler re-fetches the payment, so the state must
  really exist at Mollie first; `deliver(ref, 'paid' | 'failed' | 'refunded')` — the event name is
  only a label on this rail. Without a webhook the return page's status poll confirms the payment.
- **Reading Mollie** (`support/providers/mollie-api.ts`): status, amount, `applicationFee` (= the
  guest service fee; none on a table deposit) and refunds of a payment, with the partner's OAuth
  token obtained through the product's own `getValidMollieToken` (refresh under its advisory
  lock). Refunds are real test-mode API calls: a refund is listed at once as `pending` while the
  payment stays `paid` with `amountRefunded` 0.00 until Mollie processes it, so "refunded" counts
  the listed refunds.
- One worker and `retries: 1` (shared provider account, a third-party page); `failures` never retries.
- **Product defects found by a real-provider run** are written as the EXPECTED behaviour and
  parked with `test.fixme` / left red until fixed, then un-parked. The three found by the first
  Mollie run were fixed 2026-12-06 and their tests now assert the fixed behaviour (consumer
  refund in Mollie test mode, no "Order received" after a failed order payment, "Payment not
  completed" instead of "Reservation confirmed" for an unpaid table deposit).

#### Stripe (`stripe`)

Consumer payments are **direct charges on the persistent Stripe partner's connected account**
(`ce2e0partner0stripe000001`, an Accounts v2 account with Stripe-managed risk), created as Checkout
Sessions; the ref is `stripe_cs_` + the session id (so `stripe_cs_cs_test_…`). Prerequisite and
readiness as for Mollie (`railReadiness('stripe')`: provider `stripe`, account id, charges enabled).

- **Platform key.** `STRIPE_CONNECT_SECRET_KEY` from `apps/user/.env.local` (a restricted TEST key;
  the driver refuses anything but `sk_test_` / `rk_test_` and never prints it). Reads
  (`support/providers/stripe-api.ts`) pass `{ stripeAccount }` like the product.
- **The hosted page** (all selectors and facts in `support/providers/stripe.ts`): `checkout.stripe.com`,
  the whole form in ONE iframe (`Secure embedded form frame`): Email, Card (choose it first), "Card
  number" / "Expiration" / "Security code" / "Name on card", button `Pay`. `4242 4242 4242 4242`
  pays; `4000 0000 0000 0002` shows "Your card was declined" and the session stays open
  (`declineAndStay`). The first "Pay" press is sometimes swallowed — the driver re-presses.
  - There is no cancel on the page: the "Back to …" link returns to `cancel_url` and leaves the
    session open. The final non-paid outcome (`RailDriver.fail`) = back link + **expire the session
    through the API**, which is what the product's own cleanup does (`openCheckoutSurvivesCleanup:
    false` — like Viva the cleanup deletes an abandoned booking at once).
  - `{ returns: false }`: the page returns to the product with a plain navigation, so the driver
    answers navigations to the product origin with a blank page.
- **Webhooks are delivered by the test**: a Connect event (with `account`) built from the REAL
  object fetched from Stripe, signed with `generateTestHeaderString` and the dummy
  `STRIPE_CONNECT_WEBHOOK_SECRET` of `env/live.env`. The handler re-fetches the session, so Stripe's
  real state decides what happens.
- **Fees.** `application_fee_amount` = the guest fee + a processing pass-through estimate (1.5% +
  EUR 0.25 of what the guest paid). An OPEN session has no PaymentIntent, so the fee is read after
  payment (`read().platformFee`, the guest fee without the pass-through). The venue is billed the
  pass-through on a third, VAT-exempt PLATFORM invoice (`Invoice.processingFee`) —
  `assertSettled` expects it on `stripe_` refs (`expectedProcessingPassThrough`).
- Refunds are real test-mode calls, visible at once on the charge (`amount_refunded`).
- Not covered yet (P1c part 2): the `failures` project on Stripe, Tap to Pay (`card-present`).

### Provider onboarding (`onboarding`, track 036 O3/O4)

Browser tests of the onboarding pages the PARTNER app owns; the providers' own hosted / embedded screens are never operated. Run with `npm run e2e:onboarding` (= `E2E_MODE=live E2E_ONBOARDING=1 playwright test --project=onboarding`). It has its OWN run mode, not a project of the plain live run, because it points the partner app's Mollie hosts at a fake (`env/onboarding.env`, sourced after `live.env` for the partner process only); in the shared live overlay every partner-app call to Mollie for the persistent Mollie partner (sign-in permission lookup, readiness, refresh) would hit the fake instead of the real Mollie. Only the partner app is booted; one worker, no retries.

- **Seeds:** a FRESH `ce2e…` partner per test (`support/onboarding.ts` `seedOnboardingPartner`: User with a bcrypt password + PartnerAccount in a chosen country + PRO subscription, optionally pre-connected providers and a venue). The sweep deletes them by id (everything `ce2e…` that is not one of the four persistent `ce2e0partner0…` partners). Sign in with `signInPartner` (credentials callback on the partner app, once per identity).
- **`assertOnboardingSettled(partnerUserId)`** (`support/invariants.ts`) ends every spec: one selected provider (or none), every venue's effective `Site.paymentProvider` a fixed point of `effectiveProviderFor`, no half-written provider columns per rail.
- **Fake Mollie** (`support/fake-mollie.ts`, started by global setup on `https://local.sunbnb.app:3955`): authorize (consent / `denied` / tampered `state`), token (ok / fail), and the `/v2` calls the callback, bootstrap, readiness and permissions make; control with `fakeMollie.set({...})`, inspect with `fakeMollie.requests()`. It is HTTPS because the Mollie SDK cannot call plain http, so the partner process runs with `NODE_TLS_REJECT_UNAUTHORIZED=0` (onboarding run only).
- **Specs** (`tests/onboarding/`): `provider-choice` (Viva is PARKED 2026-12-08: the hub shows Mollie + Stripe only for ES / FI / NO / US / no country; Mollie's "Card at the lounger" reads None everywhere, only Stripe shows Tap to Pay; not-ready selection keeps the previous provider and says so; a partner connected to both Mollie and Stripe switches both ways with one click and all venues flip; onboarding the second provider keeps venues on the first until ready, then flips; a legacy stored Viva selection renders none selected), `viva` (parked: `/account/viva` redirects to the hub, the account page and `/api/onboarding-status` carry nothing about Viva; the three stub tests -- connect / second connect / disconnect -- are `test.skip` "Viva parked 2026-12-08"), `mollie` (connect, needs-data bootstrap, non-fatal method failure, denied, bad state, missing params, token failure, `returnTo`, unauthenticated, refresh, disconnect), `stripe` (real Stripe test platform: Start creates one Stripe-managed account, Stripe's embedded onboarding iframe is mounted, reload resumes the same account, Disconnect; every created account is deleted in `afterEach`; the Complete state is checked READ-ONLY by signing in as the persistent Stripe partner).
- **Not covered:** the inside of Stripe's embedded onboarding and Mollie's real consent screen (L5 manual checklist); Stripe `account.updated` webhook transitions (L2 integration tests); Mollie token refresh / revoked refresh token (L2).
- A known-red product defect is committed as `test.fixme` (see the spec comment for file:line).

### Live mode on the Viva stub (`viva`, `card-present`)

> **Viva is parked (2026-12-08) and its e2e tests are EXCLUDED by default.** Without `E2E_VIVA=1`
> the `viva` project is not listed, `card-present/viva-terminal.spec.ts` and
> `failures/terminal-abandoned.spec.ts` are ignored, and the Viva rail drops out of the per-rail
> failure specs (`railReadiness('viva')` is not ready). `card-present` then holds only the Stripe
> Tap to Pay specs. Everything below still applies when you opt in:
> `E2E_VIVA=1 E2E_MODE=live npx playwright test --project=viva --project=card-present`.

No real provider is involved: `VIVA_MODE=stub` swaps in the in-repo Viva clients
(`packages/data/src/viva/checkout-stub.ts`, `stub-client.ts`), everything else is the real code path
(`POST /api/payment/create`, the return route, the webhook, the collect state machine).

- **Seed requirements.** The persistent `viva` partner is a synthetic verified merchant
  (`vivaAccountId`, `vivaMerchantId`, `vivaVerificationStatus = 'verified'`, `paymentProvider =
  'viva'`, PRO subscription); each site gets `Site.paymentProvider = 'viva'`. **Every sale needs a
  fee > 0** — the Viva adapter refuses a zero ISV fee (`viva-adapter.ts`); only a table deposit goes
  through with `isvAmount 0`. Card-present also needs a `VivaTerminal` row on the site
  (`seedVivaTerminal`).
- **Online checkout.** The guest is sent to `/payment/viva/stub?ref=<orderCode>` (it shows the
  amount the provider charges). `stubPay(page)` / `stubFail(page)` press the button and let the
  browser follow the Viva return redirect ONCE; `{ returns: false }` drops the redirect (the guest
  never comes back). The test delivers webhooks itself: `deliverWebhook(orderCode, VIVA_EVENT.paid
  | failed | reversed, { times, concurrent })`. The webhook is unsigned and acts only on the
  re-fetched (stub) transaction state.
- **Stub quirk.** The stub page's buttons run a server action that `redirect()`s to a route
  handler, so Next's client requests the return route twice (RSC fetch, then navigation). The
  driver lets only the navigation through; concurrent confirmation is tested on purpose in
  `failure-baseline.spec.ts`.
- **The stub stores are per process.** A `vso_` order exists only in the user app, a terminal
  session only in the partner app: a partner-side refund of a Viva ONLINE payment cannot be tested
  on the stub.
- **Terminal magic amounts** (the server mints the session id, so the amount is the lever): a
  sale whose amount in cents ends in **`13` declines** at once; ending in **`14` never resolves**
  (pending until aborted); anything else auto-approves after `VIVA_STUB_RESOLVE_AFTER_MS`. The
  amount is the GUEST total (venue price + fee): price 9.64 + fee 0.49 = 10.13 declines.
- **Expected failures carry a condition**: `test.fail(<the exact symptom>, …)` after the act, so a
  different breakage shows up red instead of hiding behind the marker.

`assertSettled` kinds: `reservation`, `order`, `rental-group`, `tab` (paid / cash), `table-deposit`,
`cash-reservation`, `cash-rental`. Which payables email a confirmation: sunbed booking ("Booking
Confirmed", only when the booking has a guest address — QR/POS and staff walk-ins have none), rental
group ("Equipment Rental Confirmed", one per group), table booking ("Reservation confirmed at …");
F&B orders and dine-in tabs send none. Cash sales: one un-voided `till_entry` + a PARTNER receipt,
never a PLATFORM invoice (a cash TAB has no till entry — `till_entry` has no tab column).

Expected failures (`test.fail()`, each with the file:line of the product gap in the spec) flip to
"unexpectedly passed" when the product is fixed — remove the marker then. Today (all live mode):
duplicate confirmation emails under concurrent confirmation (G14), a canceled rental keeps its stock
(G8), the partner cannot refund a Viva terminal payment (F21), an anonymous guest lands on "No
booking found" after paying a rental, and the tab's paid screen loses the total and the receipt
link after a hosted-page redirect.

Two harness mechanics worth knowing: (1) pages are server-rendered, so a button is clickable before
React attached its handler — wait with `hydrated(locator)` before the first click on a page;
(2) `next dev` mounts a dev-tools overlay (`<nextjs-portal>`) that intercepts clicks in the
bottom-left corner — `fixtures.ts` hides it.

Specs import `test` / `expect` from `../../fixtures`, **not** from `@playwright/test` directly, so
every test gets the cookie-banner dismiss and the `pageErrors` collector for free. **Every spec
that creates a payable ends in `assertSettled`** (status, payment ref, invoices, availability
through the public route and exactly one confirmation email must agree).

## Running against the test environment (`E2E_TARGET=test`)

A second **target**: the deployed test environment (user app `https://test.sunbnb.app`, partner app
`https://partnertest.sunbnb.app`, overridable with `E2E_USER_URL` / `E2E_PARTNER_URL`) on the shared
Neon TEST database, with the providers' real test modes. `E2E_TARGET=local` (default) is everything
described above and is unchanged. Founder decisions (2026-12-06): the suite may seed and sweep its own
`ce2e…` rows in the shared TEST database; **happy paths + refunds only** — no failure / recovery
specs, no cron triggering.

```bash
npm run e2e:test-env -w @repo/e2e            # = E2E_TARGET=test playwright test
E2E_TARGET=test npx playwright test --list    # the remote set; boots nothing, writes nothing
npm run e2e:selftest -w @repo/e2e             # harness self-test of the conservative sweep (LOCAL db)
```

**Runs:** projects `mollie` and `stripe` (every `tests/online/` happy path and the refund leg; not
`failure-baseline`) and `free`. No `webServer`. Not present: `viva` (the Viva stub is unavailable —
`VIVA_MODE` there is unknown, `stubAvailable=false`), `failures`, `card-present`, `cash`, `demo`,
`onboarding`. The failure-flavoured tests inside the online files (payment canceled / expired,
"return only") are `test.skip`ped with a reason on this target, so the reporter lists them as skipped.

**Prerequisites (all checked by global setup, with a message when missing):**
1. Both apps answer; `POSTGRES_URL_TEST` is in `packages/data/.env.local` (read in code, never printed;
   refused if it names the same database as production or local).
2. The TEST database carries every migration of this checkout (`_prisma_migrations` vs
   `packages/data/prisma/migrations`) — i.e. the deploy happened (`./promote-to-test.sh` migrates it).
   The suite never migrates a shared database.
3. The persistent partners exist in the TEST database: run `node e2e/scripts/setup-provider-partners.mjs
   --target=test` once (with `apps/partner/.env.local` sourced for the Stripe key). It attaches the SAME
   Stripe test connected account id as locally (the column is unique per database) and verifies it by
   retrieving it — **assumption:** the test environment's Vercel project uses the same Stripe test
   platform; global setup re-checks with `accounts.retrieve`. The Mollie partner is created but NOT
   connected: sign in at partnertest.sunbnb.app as `mollie@partner.e2e.sunbnb.invalid`
   (`E2E_PARTNER_PASSWORD` in `e2e/.env.e2e.local`), /account/payments → Mollie → choose the organisation
   **Refactory DX Oy**. A rail whose partner is not connected is skipped, as locally; with neither
   connected the run aborts.
4. Real webhooks: Mollie (the webhook URL is per payment, built from the app URL) works as is; for Stripe
   a **Connect** webhook endpoint for the test environment's URL must exist on the platform
   (`checkout.session.completed`, `charge.refunded`) — without it only the return-page path confirms and
   the "webhook only" test times out after 90 s.

**What differs, per capability (`support/env.ts` `capabilities()`):**

| Capability | local | test | Consequence on `test` |
|---|---|---|---|
| `selfDeliverWebhooks` | yes | no | `webhook()` (`support/remote.ts`) waits (90 s) for the REAL webhook's effect, then 8 s of grace; the HTTP-200 / duplicate-delivery assertions are recorded as `not-asserted` annotations. The "return only" test is skipped (the real webhook always arrives). |
| `emailOutbox` | yes | no | "exactly one confirmation / cancellation email" is not asserted (annotation); `readOutbox()` throws on this target so a missing capability can never pass vacuously. |
| `canRunCrons` | yes | no | no reconcile / cleanup is triggered (they are global jobs on a shared DB). |
| `stubAvailable` | yes | no | no Viva rail. |
| `mayDeleteInvoices` | yes | no | conservative sweep, below. |

Still asserted on `test`: everything `assertSettled` checks in the database (status, `paymentRef` prefix,
`paymentAmount` = venue price, `guestServiceFee` snapshot, PARTNER + GUEST invoice counts/totals/numbers,
processing pass-through, availability through the public route), the provider's own view (charge = venue +
fee, platform fee, refunded in full), and the browser flow through the hosted pages.

**Guest emails** really go out through Resend there. `@e2e.sunbnb.invalid` would hard-bounce from the
platform's own sender domain, so on this target guests are `delivered+ce2e-<label>…@resend.dev`
(Resend's test inbox: accepted, delivered nowhere). `E2E_GUEST_EMAILS=invalid` forces the old domain.
The sweep matches both.

**What a run leaves behind** (conservative sweep, `support/sweep.ts`): it creates and deletes only `ce2e`
rows, and never deletes an invoice, a Veri*factu record or a numbering/chain row, never rewinds a chain
head (PLATFORM invoice numbers keep rising; e2e invoices stay under the persistent e2e partners, which are
`isTestAccount`). A site nothing invoiced points at is deleted with its seats / reservations / orders / rentals.
A site an invoice points at (`Invoice.reservationId` / `orderId` / `tableReservationId` / `tableTabId`, or
a payable carrying an invoiced `paymentRef`, rentals included) is **retired** — `Site.status = 'inactive'`
(its public pages 404), a linked restaurant `publicOnStandaloneApp = false` — and keeps all its rows,
because deleting it would SET NULL the invoices' links. Remaining after every run: those inactive sites and
their payables, all invoices + credit notes + Veri*factu records, the guest users that own those payables,
their payment attempts, the four persistent partners (+ subscriptions). Every paid test therefore adds
3 invoices (Stripe: 4) forever. Deliberately not done: any cleanup at the providers (test-mode objects).

Not provable read-only before the first run: whether demo mode is compiled into the test deployment
(the happy paths assert the provider ref prefix and fail at once on `pi_demo_*`).

## Growing the suite

One spec file per order type inside a project (`sunbed-web`, `sunbed-qr`, `fnb-order`,
`dine-in-tab`, `rental`, `table-deposit`, `refund`); the matrix and the failure tests are in
`.claude/tracks/036-payment-reliability-e2e.md`. Seed through `support/seed.ts` (add builders
there, with `e2eId()` ids, and their rows to `support/sweep.ts`), extend the `assertSettled` union
for a new payable kind, and keep page selectors in a `support/` driver. Surface mechanics come from
the **`verifier-sunbnb`** skill. If the product does not do what a test should assert, mark it
`test.fail()` / `test.fixme` with the file:line — do not bend the assertion.
