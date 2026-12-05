import { test } from '../../fixtures'

/**
 * card-present / tap-to-pay — Stripe Tap to Pay (Stripe Terminal, direct charge on the venue's
 * connected account), the server leg the floor app drives over `POST /api/manage/rpc`.
 *
 * ALL `test.fixme`: it needs a REAL Stripe test connected account with charges enabled
 * (`E2E_STRIPE_CONNECT_ACCOUNT_ID` in the gitignored e2e/.env.e2e.local — a founder prerequisite
 * of P1c, not available yet). No Stripe call is made from this file today.
 *
 * Prerequisites when it is unblocked:
 *   - `seedPartner('stripe')`: `stripeConnectAccountId` = the env account (the column is @unique,
 *     so a dedicated account), `stripeConnectChargesEnabled = true`, `paymentProvider = 'stripe'`,
 *     a `country` where `availabilityFor('stripe', country).cardPresent === 'tap-to-pay'`
 *     (collectReservationPayment checks both before the machine runs,
 *     apps/partner/app/sites/[id]/manage/actions.ts ~:2023); sites with `paymentProvider = 'stripe'`.
 *   - The server leg only creates / cancels / reads a PaymentIntent. The TAP itself happens in the
 *     Stripe Terminal SDK on the phone: success is testable only if a simulated reader can confirm
 *     the intent server-side (`stripe.testHelpers.terminal.readers.presentPaymentMethod` works for
 *     server-driven readers, NOT for Tap to Pay on a phone) — otherwise success stays with the
 *     `packages/data` integration tests, and that is to be documented here as n/a.
 */

test.fixme('tap to pay: collect.start creates a PaymentIntent on the connected account', async () => {
  // 1. Seed a stripe site + seat + manage token; createWalkIn (support/providers/terminal.ts).
  // 2. rpc('collectReservationPayment', [siteId, reservationId, key, { method: 'tap-to-pay' }])
  //    → { status: 'ok', amount, guestServiceFee, guestTotal, tapToPay: { paymentIntentId,
  //      clientSecret, stripeAccount, locationId, currency: 'eur' } }.
  // 3. DB: status `processing`, paymentRef `stripe_pi_<pi_…>`, the fee snapshot.
  // 4. Stripe (test mode, { stripeAccount }): the intent's amount = venue + fee (cents),
  //    application_fee_amount = fee + processing pass-through (fee-policy.ts), status
  //    `requires_payment_method`.
  // 5. rpc('getStripeConnectionToken', [siteId, key]) → { status: 'ok', secret, locationId }.
})

test.fixme('tap to pay: cancelCollection cancels the intent and reverts to unsettled cash', async () => {
  // 1. As above up to step 3.
  // 2. cancelCollection(siteId, reservationId, key) → { status: 'ok', paymentStatus: 'cash' }.
  // 3. DB: `paid-in-cash`, paymentRef NULL, guestServiceFee NULL, no invoice, the bed kept.
  // 4. Stripe: the intent is `canceled`.
})

test.fixme('tap to pay: an abandoned collect (staff never polls, never cancels) is recovered', async () => {
  // Gap G4 / G5 territory (fix M6: the partner collect-reconcile cron). Today nothing sweeps a
  // `stripe_pi_` reservation left in `processing`:
  // 1. Start a collect, then do nothing.
  // 2. Backdate the reservation 16 min; run the partner collect-reconcile cron (does not exist yet).
  // 3. Expected: an unpaid intent is canceled and the walk-in reverts to cash; a paid one settles.
})

test.fixme('tap to pay: success settles with PARTNER + GUEST + processing invoices', async () => {
  // Only if a simulated reader can confirm the intent (see the header) — else n/a here.
  // Expected settle: `stripe_pi_` ref, PARTNER invoice = venue, GUEST PLATFORM invoice = fee, and
  // a B2B PLATFORM processing-only invoice to the venue (`Invoice.processingFee`), no till entry.
})
