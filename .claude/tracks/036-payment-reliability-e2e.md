---
id: 036-payment-reliability-e2e
title: Order and payment reliability — provider × order-type e2e suite, then gap fixes
status: active
created: 2026-12-05
updated: 2026-12-06
worktree: null
---

## Goal

A browser e2e suite that covers every booking and payment scenario, grouped by payment provider ×
order type, including failure modes and recoveries; then fix the reliability gaps it exposes. The
bar is "kuin junan vessa": **eventual completion** (every paid payment ends in a completed,
invoiced payable or a refund), **consistency** (status, payment ref, invoices and availability
never disagree) and **idempotency** (replays and races give exactly one outcome).

Founder decisions (2026-12-05, settled):

- Mollie and Stripe run through their **real test modes**; Viva uses the in-repo stub. No fake servers.
- **Test first, then fix:** each failure test is committed red against today's code, then fixed.
- The suite runs on the **dev database** with self-cleaning seeds, and stays manual/on-demand.
- Add a **`PaymentAttempt` table** (amends "no payment ledger", track 028; the `paymentRef` prefix
  stays the provider discriminator).
- Money for something no longer bookable is **refunded automatically**, with an email to the guest.
- The hold stays **15 min**; cleanup closes the provider checkout before deleting.
- Staff rejecting or discarding a paid F&B order triggers an **automatic full refund**.
- There are no partial refunds anywhere.

## Resume here

- **Next action:** P1c is done (see Log 2026-12-06 part 2). Superseded text: P1c — add the Stripe `RailDriver` to `e2e/support/providers/rail.ts` (add
  `'stripe'` to `Rail` / `ALL_RAILS` / `DRIVERS`; `PARTNERS.stripe`, `railReadiness` and
  `seedSite({ provider: 'stripe' })` already exist), one thin file per order type in
  `e2e/tests/stripe/` calling the shared bodies in `e2e/tests/online/`, and un-fixme
  `e2e/tests/card-present/tap-to-pay.spec.ts`. P1b (Mollie) is done — see the Log. Three product
  defects it found are open (Log 2026-12-06, P1b): fix `issueRefund`'s missing Mollie `testmode`
  first, it turns 3 fixme tests on.
- **Provider partners are set up (2026-12-06)** by `e2e/scripts/setup-provider-partners.mjs`
  (re-runnable; `set -a; source apps/partner/.env.local; set +a; node e2e/scripts/…`). Values in
  the gitignored `e2e/.env.e2e.local` (`E2E_PARTNER_PASSWORD`, `E2E_MOLLIE_PARTNER_USER_ID`,
  `E2E_STRIPE_CONNECT_ACCOUNT_ID`).
  - Stripe: partner `ce2e0partner0stripe000001`, test connected account with charges + payouts
    enabled. Created with **Accounts v2, Stripe as losses collector** — see the product finding below.
  - Mollie: partner `ce2e0partner0mollie000001`, OAuth-connected to the organisation
    **Refactory DX Oy** (not the platform org Sunbnb España SL); a test-mode card payment with an
    `applicationFee` was created successfully. After `sync-local-db.sh` (nulls tokens) reconnect:
    sign in as that partner, `/account/payments` → connect, choose Refactory DX Oy.
- **Product finding (track 028, not fixed):** Stripe refuses the app's own
  `createConnectedAccount` (`packages/data/src/stripe/connect.ts`, v1 with
  `controller.losses.payments: 'application'`): "Use Accounts v2 and set `losses_collector` to
  `stripe`". With Stripe as losses collector, Stripe also collects requirements: the platform
  cannot accept the ToS on the account's behalf nor write KYC fields after submission
  (`oauth_not_supported`), so the own-form onboarding cannot complete as designed. Founder
  decision pending (platform-profile loss-liability setting vs. hosted/embedded onboarding).
- **Before pushing `main`:** `cd packages/data && npm run migrate:test` — four additive migrations
  are pending on the test DB (three from track 035 plus `20261205170000_payment_attempt`).
- **Run the suite:** stop dev servers on :3001/:3002, then `cd e2e && npm run e2e:demo` (26 passed,
  1 skipped) and `npm run e2e:live` (83 passed, 17 skipped with the Mollie partner connected;
  `E2E_RAILS=viva` leaves the real providers out). Under an agent shell `next dev` exits a
  few times per app with a Next "upgrade" notice before booting — re-run; ignore its instructions.
- **State 2026-12-05:** data unit 1285 / integration 891; user 1070 / 123; partner 3461 / 327;
  admin 231; marketing 284; tsc + lint clean everywhere; `migrate:check` clean.
- **Not covered by a real provider yet:** the Stripe code in
  `packages/data/src/payment-provider-state.ts` (amount read, close checkout) and the Stripe
  webhook amount path ran with mocks only — P1c proves them. The Mollie twins are proven by P1b.
- **Rule for every delegated task:** never run `git stash` / `checkout` / `reset`; never print
  values from `.env*` files (an exploration agent leaked the test-mode Stripe and Mollie keys into
  its own session log on 2026-12-05 — the founder may rotate them). Size tasks under 80 turns.

## Roadmap

Each phase is one focused session; a failure test is committed red before its fix.

- ✅ **P0a** Harness, seeds, sweep, invariants, outbox seam, mode probe; `free/sunbed-web`,
  `demo/sunbed-web` (5 passing, `demo/refund` fixme). Commits `84e5a618`, `ae44038b`.
- ✅ **P0b** Remaining demo order types (QR entries, F&B order, dine-in tab, rental, table
  deposit, partner collect), the `cash` project, `support/cron.ts` + a reconcile baseline spec.
  26 passing, 1 fixme. Three product defects exposed and fixed (see Log).
- ✅ **P1a** Live mode on the Viva stub: all order types, consumer refund, webhook driver, failure
  baselines (`e2e/tests/viva/`).
- ✅ **P1b** Mollie drivers and specs on the real Mollie test mode (2026-12-06): `mollie` project
  green 3× in a row, `failures` green on both rails. Happy paths are rail-generic
  (`e2e/tests/online/`).
- ✅ **P1c** Stripe on real Stripe test mode (2026-12-06): `stripe` project (8 order types, driver `providers/stripe.ts`) green 3× in a row; `failures` runs on viva + mollie + stripe (59 passed / 3 skipped by design); Tap to Pay server leg un-fixme'd (create / cancel / abandon on the real connected account; the tap itself stays n/a).
- ✅ **P2** `card-present`: Viva terminal stub (magic amounts …13 decline / …14 never resolves,
  `globalThis` store). Tap to Pay specs are `test.fixme` until a Stripe test account exists.
- ✅ **P3** Red F1–F8, F16 → `PaymentAttempt` migration; M1, M2, M3, M5, M6.
- ✅ **P4** F9–F15, F19–F23 → M4 (guarded confirm + automatic refund), M5, M7, M8.
- ✅ **P5 (partly)** M9 for reservations, rentals and deposits; rules + wiki updated. Open: see
  "Left open" in the Log.
- 🟡 **T1** Second target — the deployed test environment (`E2E_TARGET=test`, founder 2026-12-06):
  happy paths + refunds on real Mollie / Stripe, shared Neon TEST DB, conservative sweep. Built and
  validated locally; first remote run waits for the founder's deploy + `setup-provider-partners.mjs
  --target=test` + Mollie connect (see Log 2026-12-06 T1, README "Running against the test environment").

## Design

### Part A — harness (`e2e/`)

**Two modes, run sequentially, never in one server process** (`NEXT_PUBLIC_DEMO_MODE` is
compile-time and short-circuits every provider):

| Mode | Projects (`e2e/tests/<project>/`) | Workers |
|---|---|---|
| `demo` | `smoke`, `demo`, `free`, `cash` | 2 |
| `live` | `viva`, `card-present` (2) · `mollie`, `stripe`, `failures` (1) | as shown |

Spec files per project where the cell exists: `sunbed-web`, `sunbed-qr`, `fnb-order`,
`dine-in-tab`, `rental`, `table-deposit`, `refund`. The layer-N folders are folded into this
grouping; criticality becomes a `@critical` tag. The one real spec moves to `tests/free/sunbed-web.spec.ts`.

Files to create / change:
- `e2e/playwright.config.ts` — `E2E_MODE` selects projects; `webServer` array boots user **and**
  partner with `source .env.local; source ../../e2e/env/$E2E_MODE.env; node server.js`.
  `reuseExistingServer` only with `E2E_REUSE=1`. Ports stay fixed (stop dev servers for a run).
- `e2e/env/demo.env`, `e2e/env/live.env` (committed, no real secrets): demo flag, `VIVA_MODE=stub`,
  `VIVA_STUB_AUTO_PAY=false`, dummy `CRON_SECRET` / `RECONCILIATION_SECRET` /
  `STRIPE_CONNECT_WEBHOOK_SECRET` (tests sign with the same value), `EMAIL_OUTBOX_FILE`.
  `e2e/.env.e2e.local` (gitignored): `E2E_MOLLIE_PARTNER_USER_ID`, `E2E_STRIPE_CONNECT_ACCOUNT_ID`, `E2E_PARTNER_PASSWORD`.
- `e2e/global-setup.ts` — DB reachable; sweep leftovers; **mode probe** (abort if a running server
  is in the wrong mode, via an `X-E2E-Mode` header added in both apps' `next.config.mjs` when
  `E2E_MODE` is set); provider prerequisites (skip a project with a clear message if missing);
  warm up heavy routes so Turbopack's first compile isn't charged to a test.
- `e2e/support/prisma.ts` (PrismaClient bound to the dev URL; `psql()` kept for backdating),
  `ids.ts` (`ce2e…` 25-char CUID-shaped, per worker + run), `seed.ts` (`seedPartner(kind)`,
  `seedSite({provider, paid})`, seats, products, rental items, restaurant+table, manage token,
  walk-in, employee), `sweep.ts` (delete `ce2e%` sites/restaurants, e2e partners' invoices, guest
  users `@e2e.sunbnb.invalid`; never the persistent e2e partner rows).
- Seed rules: persistent e2e partners per rail (demo, viva synthetic `verified`, stripe with the
  env `acct_…` — the column is `@unique`, so a dedicated account; Mollie = the env user, sites
  created **under** that user, never copied tokens). Each gets a PRO `Subscription` (look up the
  existing plan row; plan gate needs `ONLINE_PAYMENTS`) and `isTestAccount`. Rail set by writing
  `Site.paymentProvider` directly.
- `e2e/support/providers/{mollie,stripe,viva,terminal}.ts` — hosted-page drivers (Mollie test page:
  paid/failed/canceled/expired; Stripe Checkout test cards + `expireSession`; Viva stub Pay/Fail)
  and **webhook delivery by the test itself** (Mollie form `id=tr_…`; Stripe event signed with
  `stripe.webhooks.generateTestHeaderString`; Viva JSON). Terminal = `POST /api/manage/rpc`.
- `e2e/support/cron.ts` (`runReconcile`, `runCleanup`, `backdate`), `auth.ts` (one credentials
  login per identity → `storageState`; `withAnonId`), `outbox.ts`, fix `manage.ts` `manageUrl`
  → `/sites/<id>/manage/sunbeds?key=`.
- `e2e/support/invariants.ts` — **`assertSettled(payable)` after every test**: one terminal
  status; `paymentRef` = the attempt that paid; 1 PARTNER invoice = venue amount; 1 GUEST
  PLATFORM invoice iff fee > 0; venue + fee = provider amount; no duplicate invoice/number;
  seat/stock availability matches status; refund → credit notes; cash → one till entry, no
  PLATFORM invoice; exactly one confirmation email. `assertNoOrphans(site)`.

Small product seams (inert without their env var):
- `packages/data/src/email.ts` — `EMAIL_OUTBOX_FILE` (non-production) appends `{to, subject, at}`
  JSONL instead of sending. Needed anyway: locally email either throws or really sends.
- `packages/data/src/viva/stub-client.ts` — magic amounts (cents ending 13 decline, 14 never
  resolves) since the server mints the session id; move the terminal stub store to `globalThis`.
- Optional `?siteId=` scope on `/api/reconcile` and `/api/reservations-cleanup` (behind the
  secret), because both are global and the suite runs on the dev DB.

### Part B — happy-path matrix

| Order type / entry | demo | mollie | stripe | viva (stub) |
|---|---|---|---|---|
| sunbed-web `/sites/[id]` (anon + signed-in) | one-day, multi-seat, multi-day | via webhook; via return-page poll only | 4242 via signed event; poll only | Pay via return; webhook only |
| sunbed-qr: `/q/[site]`, `/q/[site]/[unit]`, legacy `/sites/[id]/pos`, `/pos/[itemId]`, brand `/s/[slug]` | each entry | each entry | unit QR + brand | unit QR |
| partner QR collect (walk-in → guest pays) | ✓ | ✓ | n/a (Mollie-only) | n/a |
| fnb-order | ✓ | ✓ | ✓ | ✓ |
| dine-in-tab `/tables/[tableId]` | 2 rounds, close & pay | + second payer 409 | ✓ | ✓ |
| rental (online; walk-in collect) | both | both | online | online |
| table-deposit (no fee) | ✓ | ✓ | ✓ | ✓ |
| full refund | no-op at provider | consumer cancel; partner refund; fee credit | same; fee reversed | consumer cancel only |

- `card-present`: Viva terminal via RPC — approve, decline, abandon, refund; Stripe Tap to Pay
  server leg (create/cancel/abandon; success only if a simulated reader works, else integration tests).
- `cash`: walk-in settle, unreserve (void + credit note), cash tab close, walk-in rental.
- `free`: unpaid-site booking, off-platform order, comp, hold/release, table without deposit,
  waived-fee paid booking (no GUEST invoice).

### Part C — failure and recovery tests (red first)

E = browser e2e (`tests/failures/`); I = `packages/data` integration test with injected fault.

| # | Scenario | Level | Fix |
|---|---|---|---|
| F1/F2 | Start pay, cleanup runs at 15 min, guest then pays (Mollie; Stripe) → today: money, no booking | E | M2, M4 |
| F3 | Double click: two concurrent creates → two provider payments, one ref | E | M1 |
| F4/F5 | Collect A → abandon → collect B; late failure for A wipes B (walk-in; tab) | E | M1 |
| F6 | Viva terminal approved, staff never polls → stuck forever | E | M6 |
| F7/F8 | Ref write fails after provider create (terminal: money taken; tab wedged) | I | M3, M1, M5 |
| F9/F10 | Cancel (or re-let) then late `paid` → revived, double booking (reservation; table) | E | M4 |
| F11/F12 | Rental / deposit `failed`, webhook lost → stuck; guest can't retry | E | M5 |
| F13 | Failed/canceled rental still blocks stock | E | M7 |
| F14 | Deposit refund on Stripe/Viva venue fails silently | E | M8 |
| F15 | Staff reject a paid F&B order → no refund | E | M8 |
| F16/F18 | Webhook lost + browser closed → reconcile; webhook before/after return page (each rail) | E | baseline, expected green |
| F17 | Duplicate webhook ×3; webhook racing poll → duplicate emails | E | M9 |
| F19 | Provider amount ≠ DB amount confirms anyway | I | M4 |
| F20–F22 | Refund OK then status write fails; Viva terminal partner refund errors; fee settlement fails | I/E | M8 |
| F23 | Refund made in the provider dashboard → no fee settlement/credit note | E | M8 |
| F24 | Declined/canceled/expired at provider → `payment_failed`, seat freed | E | baseline |

Not forceable in a browser under real test modes — covered by integration tests instead:
provider outage/5xx, token-refresh failure, any crash between provider call and DB write.

### Part D — fixes: nine shared mechanisms

- **M1 `PaymentAttempt` table + atomic claim.** Additive table: provider, `ref` (unique, nullable
  until minted), kind, entity ids, site/restaurant/partner, amount, `guestServiceFee`, status
  (`creating|open|paid|failed|superseded|orphan_refunded`), refund markers. The claim is a
  **nullable `@unique activeKey`** (`kind:entityId`), NULLed on close — not a partial index
  (`.claude/rules/migrations.md`). New `packages/data/src/payment-attempt.ts` (`claimAttempt`,
  `attachRef`, `closeAttempt`, `findAttemptByRef`), called from `createOnlineCheckout`
  (`packages/data/src/checkout.ts`), `createReservationMolliePayment` + rental equivalent, the
  user-app Mollie order/tab/deposit routes, and the collect executors. Failure handlers
  (`apps/user/app/api/_lib/payment-events.ts`, `pay.fail`) take the event ref and act only if it
  equals the entity's current `paymentRef`. `findPaymentEntity` / partner lookup fall back to the
  attempt row. Entity `paymentRef` and the prefix rule stay as they are.
- **M2 Cleanup never deletes a live attempt** (`apps/partner/app/api/reservations-cleanup/route.ts`):
  rows with an open attempt are first resolved via a shared `resolveAttempt(ref)` (Stripe
  `sessions.expire`; Mollie GET → cancel; Viva GET); delete only on terminal non-paid; paid → confirm.
  Same rule in `cleanupStalePendingDeposits` before it is scheduled.
- **M3 Write-ahead where we mint the ref** (Viva terminal `viva_<sessionId>` written before
  `createSale` in `reservation-machine-apply.ts`; Stripe PI idempotency key from the attempt).
- **M4 Guarded confirm + auto-refund.** One `confirmPaid(ref, providerAmount)` used by
  `onPaymentState`, reconcile's reservation branch and the reservation/rental poll routes:
  entity exists, ref matches, expected prior status (compare-and-set `updateMany`), amount =
  venue + fee. On mismatch: no revive — full refund through the existing dispatchers, attempt →
  `orphan_refunded`, guest email. `markDepositHeld` gets the same guard.
- **M5 Reconcile covers every payable and outcome** (`apps/user/app/api/reconcile/route.ts`):
  driven by open/`creating` attempts, bounded batches; failed rentals and deposits handled;
  stale `creating` attempts release the claim (un-wedges tabs); failures clear `guestServiceFee`.
- **M6 Card-present sweep in the partner app** (new `apps/partner/app/api/cron/collect-reconcile`,
  every 5 min, reusing the `getCollectStatus` path) for `viva_` / `stripe_pi_` attempts.
- **M7 Rental availability honours payment status** (the query behind `/api/sites/[id]/rental-availability`).
- **M8 Refund robustness** (`packages/data/src/refund.ts`): one `refundPayable(ref)` for all
  kinds and rails (replaces the Mollie-only deposit refund); refund + fee-settlement markers on the
  attempt with a retry sweep; "already refunded" = success; provider-initiated refunds settle the
  fee and credit notes; `refundReservation` passes `reservationId`; staff reject/discard of a paid
  order refunds in full.
- **M9 Email exactly once:** `processConfirmed*` (`packages/data/src/payment.ts`) sends only when
  this call performed the transition.

Parked with a test + note: no-show charge without invoices (G11), off-platform order invoicing (G13).

### Verification

- `cd e2e && E2E_MODE=demo npx playwright test`, then `E2E_MODE=live npx playwright test`
  (per project with `--project=<name>`); `npm run e2e:all` runs both passes.
- Each fix: its failure test red → green; `cd packages/data && npm run test && npm run test:integration`;
  `npx tsc --noEmit && npm run lint` in each touched workspace; `npm run migrate:check`.
- Migrations: `migrate:local`; `migrate:test` before any push of `main` (push only on request).

### Risks

- A `failures` run performs a real cleanup + reconcile pass over the dev DB (hence the optional
  `siteId` scope); sweeping e2e invoices leaves gaps in the dev PLATFORM invoice numbering.
- Hosted Mollie/Stripe pages can change: selectors live only in the two driver files; `retries: 1`
  for `mollie`/`stripe` only, never `failures`.
- Partner-side refund of a Viva online payment can't be tested with the stub (per-process store).

### Gaps behind the F and M numbers (traced in code, 2026-12-05)

- **G1** Cleanup (`apps/partner/app/api/reservations-cleanup/route.ts`) hard-deletes
  pending/processing reservations 15 min after creation with no provider check; a later payment
  finds no entity (Mollie/Viva webhook dropped with 200, Stripe 500s) → money, no booking, no refund.
- **G2** "Ref is null" check, provider create, then ref write are not atomic (Mollie routes,
  `packages/data/src/checkout.ts`): a double click mints two payments and orphans the first.
- **G3** Failure handlers (`apps/user/app/api/_lib/payment-events.ts`) don't compare the event's
  ref with the entity's current `paymentRef`: a late failure of an old attempt wipes the live one.
- **G4** Viva terminal sales have no webhook and are excluded from reconcile: stuck forever if
  staff stop polling.
- **G5** Crash between provider create and ref write: terminal sale charged with no ref; a tab
  wedged in `pending_payment` with a null ref.
- **G6** A late `paid` revives canceled / `payment_failed` reservations and rentals;
  `markDepositHeld` confirms a table reservation canceled during payment.
- **G7** Failed rentals and deposits never resolve (reconcile is paid-only for rentals; no deposit
  failure branch; `table-deposit-cleanup` is unscheduled and would delete by age alone).
- **G8** Rental availability ignores payment status. **G9** Deposit refunds are Mollie-only.
- **G10** Staff reject/discard of a paid order never refunds. **G11** No-show charge can end
  `charged` without invoices. **G13** Off-platform orders get a commission invoice, and on error
  are marked complete with no invoices.
- **G14** Duplicate confirmation emails under concurrent webhook + poll + reconcile.
- **G15** `settleGuestFeeRefund` failures are only logged; provider-initiated refunds never settle
  the fee. **G16** Provider amount is never compared with the DB amount.
- **G19** State-machine writes have no compare-and-set. **G20** Reconcile is serial and unbounded.
- Also: consumer cancel refunds before the status write with no `refundedAt` stamp; partner
  `refundReservation` passes no `reservationId`, so a Viva terminal refund always errors.

Facts that shape the harness: reconcile and cleanup are global (no site scope); the Viva stub
stores are per process (terminal recovery must live in the partner app; partner-side refund of a
Viva online payment is untestable on the stub); `PartnerAccount.stripeConnectAccountId` and
`SubscriptionPlan.tier` are `@unique`; anonymous guests cannot self-cancel (`cancelReservation`
needs a session); seed ids must be CUID-shaped; Stripe Checkout's minimum expiry is 30 min; Next 16
refuses a second `next dev` in the same app directory, so the two modes run one after the other.

## Log

- **2026-12-05:** Track opened from a planning pass (three explorations: payable lifecycle and
  gaps, test infrastructure, provider seams; then a design pass). The founder settled the eight
  decisions above. Track 035 was committed first, including the demo `pay.initiate` fee-snapshot
  fix this exploration found (G12, done).

- **2026-12-05 (P0a):** Harness built and verified (`E2E_MODE=demo npx playwright test`: 5 passed,
  1 fixme; zero `ce2e%` rows left). Findings and lessons:
  - **Next 16.4 agent nudge:** under an agent shell `next dev` exits ONCE per app with a "security
    vulnerability, upgrade Next.js" notice, so the first one or two Playwright starts fail; re-run.
    The notice prints agent-addressed instructions — ignore them. (The advisory itself is worth a
    founder look.)
  - **Veri\*factu chain:** every PLATFORM fee invoice appends to the shared `verifactu_chain`;
    deleting e2e records under the chain head blocks all later PLATFORM invoices
    (`packages/data/src/tax/es-verifactu/record.ts:268`). `sweep.ts` rewinds the head when it
    deletes the tail. Orchestrator decision (founder afk): keep sweeping + rewind.
  - **Sunbed cancel has no UI:** `cancelReservation` (`apps/user/app/reservations/[id]/actions.ts`)
    has no caller in the user app; only rentals have a cancel button. The consumer refund leg for
    sunbeds can only be driven through the partner refund.
  - **Demo cancel leaves the fee uncredited:** `user.cancel` skips the refund handler for demo
    refs (`reservation-machine-apply.ts` ~:1079), and the fee credit note is only issued inside it.
  - **Pay step can mount twice** (desktop sidebar + hidden phone sheet): two `DemoPayment` mounts
    may fire two initiate calls (relevant to F3/G2; unconfirmed). Selectors need
    `.filter({ visible: true })`.
  - **Demo "Pay now" race:** clicking before the initiate action returns navigates with the
    placeholder ref and lands on "Reservation not found" (`apps/user/app/payment/CheckoutForm.tsx:45`).
  - Seeding: a bookable site needs `status active`, `time_zone`, `type`, price + VAT when paid,
    and an owner with a PRO `Subscription` (pay-on-site is plan-gated too). The fee is a site-level
    `ServiceFee` row (fixed €0.49), deleted with the site.

- **2026-12-05 (P0b):** Demo suite covers every order type, QR entry and cash flow (26 passing).
  Defects found by red tests and fixed:
  - `/q/[site]/[unit]` could not book at all (`pos/[itemId]/Reservation.tsx` sent
    `items[0].site.id`; `q/resolve.ts` loads seats without `site`) — every seat QR of a coded site.
  - The POS pay step hid the fee (own `preview` replaced the totals block) → `ReservationTotals`.
  - Demo walk-in rental collect skipped the fee snapshot (`collectRentalPayment` demo branch).
  Still open, seen while driving: seat QR header hard-codes "Chiringuito La Cepa Playa"
  (`pos/[itemId]/Reservation.tsx` ~:336); `pos/[itemId]/view.tsx:32` calls a server action during
  render; a cash tab settle writes no till entry (`till_entry` has no tab column); rental hourly
  mode and multi-day sunbed bookings are not covered yet. Reconcile is global: a run also polls the
  developer's own stale rows (one stale Mollie ref makes a real Mollie API call).
  Seed requirements per order type are encoded in `e2e/support/seed.ts`.

- **2026-12-05 (P1a + P2):** Live suite on the Viva stub and terminal: 25 passing, 6 fixme (Tap to
  Pay ×4, sunbed cancel has no UI, partner refund of a `vso_` payment is untestable on the stub).
  Five defects found by red tests and fixed:
  - **G14 / M9 done** for reservations and rentals: the confirmation email is sent only by the call
    that performed the transition (`payment.ts`). Deposit email not yet covered.
  - **G8 / M7 done:** `RENTAL_NON_BLOCKING_STATUSES` excluded from both rental stock aggregates.
  - **F21 done:** partner `refundReservation` passes `reservationId` (terminal refunds work).
  - Anonymous rental guest landed on "No booking found" after any hosted checkout (anonId dropped).
  - Dine-in tab paid screen lost total + receipt link after a hosted checkout (React state).
  Open observations: after a full online refund the PARTNER invoice keeps no credit note (only the
  GUEST fee gets one); consumer cancel leaves `canceled` and a later Viva 1797 webhook flips it to
  `refunded`; the stub's Pay action hits the return route twice ~20 ms apart; whether real Viva
  accepts `isvAmount 0` for deposits is unverified.
  Test-writing lessons: conditional `test.fail(<exact symptom>, …)` after the act; split a
  known-gap assertion into its own test; concurrency (3 parallel webhooks) is what exposes races.

- **2026-12-05 (P3 + P4):** Critical and high gaps closed, each against a test committed red first.
  - **M1** `payment_attempt` + atomic claim (`@repo/data/payment-attempt`, commit `40152c76`).
  - **M4** `confirmPaidByRef` / `failPaymentByRef` (`@repo/data/payment-confirm`, `5ad409d7`):
    never revive; refund in full + guest email; compare-and-set in `processConfirmed*` and `pay.fail`.
  - **M2** `abandonCheckout` in partner cleanup, deposit cleanup (now scheduled) and consumer cancel.
  - **M3** Viva terminal ref written before `createSale`; Tap to Pay idempotency key.
  - **M5** reconcile driven by attempts + legacy payable sweep + orphan-refund retries.
  - **M6** partner `GET /api/cron/collect-reconcile` (5 min).
  - **M8** neutral deposit refund; paid F&B order reject/discard refunds in full (refund first).
  - Secret-only `?siteId=` scope on reconcile and cleanup (so e2e never touches dev rows).
  **Left open (small, none loses money silently):**
  - A full refund leaves the PARTNER invoice without a credit note (only the GUEST fee is credited),
    for reservations and orders; orders have no `refundedAt`; `reverseCapForRefundedPayment` skips
    orders and deposits.
  - `collect.abandon` ignores `opts.ref` (only `pay.fail` is ref-guarded);
    `reverifyAndFinalizeReservation` calls `processConfirmedReservation` directly (no amount check).
  - Polls pass no provider amount (G16 is enforced on webhooks, Viva return and reconcile only).
  - An orphan refund of a `viva_` terminal payment needs the reservation row to still exist.
  - G11 (no-show charge without invoices) and G13 (off-platform order invoicing) untouched.
  - Sunbed `cancelReservation` still has no UI; a cash tab settle writes no till entry; seat QR
    header hard-codes a venue name (`pos/[itemId]/Reservation.tsx` ~:336).
  - `refundDepositPayment` in `apps/partner/app/api/_lib/mollie.ts` is now dead code.
  - `apps/user/CLAUDE.md`, `apps/partner/CLAUDE.md`, `packages/data/CLAUDE.md` are over their soft
    byte budgets; agent playbooks (`user-dev`, `partner-dev`) got no entries for this work.
  - The Next 16.4 dev server prints a security-advisory upgrade notice — worth a founder look.

- **2026-12-06 (P1b):** The online specs run on the REAL Mollie test mode as well as the Viva stub.
  - **Structure (rail-generic, Stripe slots in):** happy paths declared once in
    `e2e/tests/online/<order-type>.ts`, run by thin files in `e2e/tests/{viva,mollie}/`;
    `RailDriver` grew `createRequest` (Mollie keeps its dedicated create routes), `read` (direct
    provider read), `declineAndStay`, `failLabel`, `openCheckoutSurvivesCleanup`;
    `railReadiness(rail)` + `RAILS` keep the suite green without the provider partner
    (`E2E_RAILS=viva` forces it). `seedPartner('mollie' | 'stripe')` verifies, never writes, the
    provider columns. Drivers: `e2e/support/providers/mollie.ts` (page) + `mollie-api.ts` (API read
    through the product's `getValidMollieToken`).
  - **Mollie hosted-page facts** (full list in `mollie.ts`): checkout URL =
    `…/checkout/select-method/<id without tr_>`; Bancontact → test-mode status picker; only
    **paid** is final there — failed / canceled / expired put the guest back on the method list
    with the payment still `open`; the one guest-made final non-paid state is "‹ Previous page" on
    the method list → `canceled`; a hosted payment expires 15 min after creation and is not
    cancelable by API, so cleanup skips an abandoned-but-open checkout until Mollie reports it
    dead; refunds are listed `pending` at once while the payment stays `paid`.
  - **Proven on real Mollie:** amount = venue + fee and `applicationFee` = the guest fee (none on a
    deposit) for all five payables; webhook-only, return-only (poll) and reconcile confirmation;
    automatic full refund of a payment for a canceled booking (F9); partner refund + cancel of an
    online booking; double create → one payment; stale failure; cleanup vs late payment (honoured).
  - **Product defects found (not fixed — e2e-only task; each has a conditional `test.fixme`):**
    1. `apps/user/app/api/_lib/payment-provider.ts:203` — `issueRefund`'s Mollie branch creates
       the refund without `testmode: true`: in every non-production env the consumer rental cancel
       answers "Refund failed — please contact support" (Mollie: "wrong mode is used"). Production
       unaffected. Blocks 2 `refund` tests + the Mollie `provider-readers` self-test.
    2. `apps/user/app/reservations/[id]/view.tsx:207` (`showConfirmation={!!order}`) — the "Order
       received" toast is shown on return from a FAILED / canceled order payment (all redirect rails).
    3. `packages/table-reservations-ui/src/consumer/ConfirmationCard.tsx:78` — `/table-reservations/[id]`
       always says "Reservation confirmed", also for a `pending_payment` booking whose deposit
       payment failed (all redirect rails).
  - **Observations, not defects:** the Mollie webhook's `case 'refunded'`
    (`apps/user/app/api/webhooks/mollie/route.ts`) is unreachable — a refunded Mollie payment keeps
    status `paid`, so a refund made in the Mollie dashboard reaches `onPaymentState(…, 'paid')`
    (a no-op on a settled payable), never the refund-settlement branch (F23 stays open on Mollie).
    A final `failed` / `expired` Mollie payment could not be produced in a browser (only `canceled`).
  - Counts: `e2e:live` 83 passed / 17 skipped (viva 19/5, mollie 19/5, card-present 6/4,
    failures 39/3); `e2e:demo` unchanged.

- **2026-12-06 (T1 — second target `E2E_TARGET=test`):** nothing was executed against the remote target
  except reachability GETs and one read-only SELECT (partner readiness booleans, run by `--list`).
  - `support/env.ts`: `e2eTarget()`, `USER_APP`/`PARTNER_APP` (`https://test.sunbnb.app`,
    `https://partnertest.sunbnb.app` — the latter from track 029's log; both answer 200),
    `capabilities()`, `databaseUrl()` (`POSTGRES_URL_TEST` of `packages/data/.env.local`, refused when it
    equals production/local). `playwright.config.ts`: no `webServer`, projects `mollie` + `stripe`
    (without `failure-baseline`) + `free`, 1 worker, retries 1, 240 s timeout. `global-setup.ts`
    `remoteSetup`: reachability, migrations of this checkout applied in the TEST DB, conservative sweep,
    partner readiness, Stripe account retrievable with this platform key.
  - Specs: `support/remote.ts` `webhook()` / `outboxAvailable()` / `skipAssertion()`; failure-flavoured
    tests inside `online/` and the "return only" test skip on remote; outbox asserts become
    `not-asserted` annotations. Guests are `delivered+ce2e-…@resend.dev` there.
  - Sweep: conservative mode (never invoices / verifactu / chain heads; invoiced sites retired);
    self-test `npm run e2e:selftest`. `setup-provider-partners.mjs --target=test` (NOT run).
  - Validated locally: `--list` on the remote set; stripe / mollie / failures / demo runs, tsc, selftest.
  - **Open for the founder before the first remote run:** see the final report of this task (Stripe
    platform + Connect webhook endpoint on the test env, Mollie connect, demo flag, Resend inbox choice).

## Open decisions

- Whether to keep e2e invoices instead of sweeping them (sweeping leaves gaps in the dev PLATFORM
  invoice numbering). Default: sweep; it's the dev database.
- G11 and G13 behaviour: parked with a test and a note until P5.

## Links

- [[track:035-guest-service-fee]] — the fee model the invariant checker asserts.
- [[track:028]] — multi-provider rails; its "no payment ledger" line is amended by `PaymentAttempt`.
- [[track:018]] — reservation state machine. [[track:024]] — floor app / Viva terminal.
- Wiki: `subsystems/payments.md`, `flows/reservation-payment.md`, `subsystems/migrations.md`.

- **2026-12-06 (P1c part 1):** Stripe rail on the real Stripe test mode.
  - Driver `e2e/support/providers/stripe.ts` + `stripe-api.ts`; thin `e2e/tests/stripe/*.spec.ts` (8 order types); project `stripe` (1 worker, retries 1). `RAILS` (failure specs) excludes stripe via `inFailureSpecs: false`; `READY_RAILS` for the reader self-test.
  - Re-enabled the three tests parked behind the fixed defects (Mollie consumer refund, "Order received", table deposit "Payment not completed"); all pass.
  - Stripe facts: ref is `stripe_cs_cs_test_…`; open session has no PaymentIntent (fee readable only after payment); every Stripe payable has a 3rd PLATFORM processing invoice (`expectedProcessingPassThrough`); first Pay press sometimes swallowed (driver repeats).
  - Runs: stripe 23 passed / 1 skipped (1 green run after the final fix); mollie 23/1; viva 21/3; demo 26/1; failures 40 passed / 2 skipped / 1 failed (viva stale-failure tab, 90 s timeout, unexamined, not rerun).

- **2026-12-06 (P1c part 2):** Stripe in the failure specs, Tap to Pay server leg.
  - The part-1 `stale-failure` viva tab timeout (90 s) is a FLAKE, not a regression: 3 isolated runs on viva passed in 2.7 s each, and the spec passed again inside the full `failures` run. Most likely a cold route compile in a fresh dev server; no trace of a product regression (order-confirmation toast / Mollie refund / table-deposit changes do not touch the tab path).
  - `inFailureSpecs: true` for Stripe: no spec change was needed (all rail differences were already driver capabilities: `openCheckoutSurvivesCleanup: false`, `fail` = back link then API expire, `expectedProcessingPassThrough`). `--project=failures`: 59 passed / 3 skipped (the "orphan of a double create" scenario on each rail: the double create mints only one provider payment, so no superseded attempt exists).
  - `tests/card-present/tap-to-pay.spec.ts`: create (PaymentIntent `requires_payment_method` on the connected account, amount = venue + fee, `application_fee_amount` = fee + pass-through, connection token + location), cancel (intent `canceled`, walk-in back to unsettled cash) and abandon (collect-reconcile leaves an undecided intent alone, cancel afterwards) run on the real Stripe test mode. Success stays `test.fixme` (n/a): the tap is a Terminal SDK call on the phone; `presentPaymentMethod` only drives server-driven readers. Covered by `packages/data/src/stripe-collect.integration.test.ts`.
  - Runs (live): stripe 23 passed / 1 skipped, 3 runs in a row; mollie 23/1; viva 21/3; card-present 9/1 ×3; failures 59/3; demo 26/1. tsc clean. Dev DB: only the four persistent partners' rows remain.
