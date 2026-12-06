import { test, expect } from '../../fixtures'
import { backdate, runCollectReconcile } from '../../support/cron'
import { expectedProcessingPassThrough, publicAvailability } from '../../support/invariants'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedSeats, seedSite } from '../../support/seed'
import { stripeIntent } from '../../support/providers/stripe-api'
import { railReadiness } from '../../support/providers/rail'
import { cancelCollection, createWalkIn, rpc, type RpcResult } from '../../support/providers/terminal'

/**
 * card-present / tap-to-pay — Stripe Tap to Pay (Stripe Terminal, direct charge on the venue's
 * connected account), the server leg the floor app drives over `POST /api/manage/rpc`.
 *
 * Runs on the REAL Stripe test mode, on the persistent Stripe e2e partner's connected account
 * (skipped, like the other Stripe specs, when that partner is not connected). The SERVER LEG only:
 * create / cancel / abandon of the `stripe_pi_…` PaymentIntent. The tap itself is a Stripe
 * Terminal SDK call on the phone; there is no server-side way to present a card to a phone
 * (`testHelpers.terminal.readers.presentPaymentMethod` is for server-driven readers only), so a
 * successful collect stays covered by `packages/data/src/stripe-collect.integration.test.ts`
 * (n/a here — see the last test).
 *
 * Prerequisites (met by the seeds):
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


const FEE = 0.49
const PRICE = 10

const ready = railReadiness('stripe')
test.skip(!ready.ready, ready.reason)

interface TapStarted extends RpcResult {
  amount?: number
  guestServiceFee?: number
  guestTotal?: number
  tapToPay?: { paymentIntentId: string; clientSecret: string; stripeAccount: string; locationId: string; currency: string }
}

async function seedFloor() {
  const site = await seedSite({ provider: 'stripe', paid: true, price: PRICE, fee: FEE, label: 'TapToPay' })
  const [bed] = await seedSeats(site, 1)
  const key = (await seedManageToken(PARTNERS.stripe)).id
  const reservationId = await createWalkIn(site.id, bed!.id, key)
  return { site, bed: bed!, key, reservationId }
}

async function startTap(siteId: string, reservationId: string, key: string) {
  const started = await rpc<TapStarted>('collectReservationPayment', [siteId, reservationId, key, { method: 'tap-to-pay' }])
  expect(started, `collectReservationPayment: ${JSON.stringify({ ...started, tapToPay: started.tapToPay && '…' })}`).toMatchObject({
    status: 'ok',
    amount: PRICE,
    guestServiceFee: FEE,
    guestTotal: PRICE + FEE,
  })
  return started.tapToPay!
}

test('tap to pay: collect.start creates a PaymentIntent on the connected account', async () => {
  const { site, key, reservationId } = await seedFloor()
  const tap = await startTap(site.id, reservationId, key)
  expect(tap).toMatchObject({ currency: 'eur' })
  expect(tap.paymentIntentId).toMatch(/^pi_[A-Za-z0-9]+$/)
  expect(tap.locationId, 'a Terminal location the SDK discovers readers at').toMatch(/^tml_/)

  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { invoices: true } })
  expect(r.status).toBe('processing')
  expect(r.paymentRef).toBe(`stripe_pi_${tap.paymentIntentId}`)
  expect(r.guestServiceFee).toBe(FEE)
  expect(r.invoices.length, 'nothing is invoiced before the tap').toBe(0)

  const pi = await stripeIntent(tap.paymentIntentId)
  expect(pi.status).toBe('requires_payment_method')
  expect(pi.amount, 'the guest is charged venue + fee').toBe(PRICE + FEE)
  expect(pi.currency).toBe('eur')
  expect(pi.applicationFee, 'application_fee_amount = fee + processing pass-through').toBe(
    Math.round((FEE + expectedProcessingPassThrough(r.paymentRef, PRICE + FEE)) * 100) / 100,
  )
  expect(tap.stripeAccount, 'a direct charge on the venue account').toMatch(/^acct_/)

  // The Terminal SDK's connection token for the same site.
  const token = await rpc<RpcResult & { secret?: string; locationId?: string }>('getStripeConnectionToken', [site.id, key])
  expect(token, 'getStripeConnectionToken').toMatchObject({ status: 'ok' })
  expect(token.secret).toBeTruthy()
  expect(token.locationId).toBe(tap.locationId)
})

test('tap to pay: cancelCollection cancels the intent and reverts to unsettled cash', async () => {
  const { site, bed, key, reservationId } = await seedFloor()
  const tap = await startTap(site.id, reservationId, key)

  const res = await cancelCollection(site.id, reservationId, key)
  expect(res, `cancelCollection: ${JSON.stringify(res)}`).toMatchObject({ status: 'ok', paymentStatus: 'cash' })

  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { invoices: true, tillEntries: true, items: { select: { id: true } } },
  })
  expect(r.status, 'back to the unsettled cash walk-in').toBe('paid-in-cash')
  expect(r.paymentRef, 'the card ref is cleared').toBeNull()
  expect(r.guestServiceFee, 'the fee snapshot is cleared').toBeNull()
  expect(r.invoices.length, 'no invoice').toBe(0)
  expect(r.tillEntries.length, 'unsettled: no till entry').toBe(0)
  expect(r.items.map((i) => i.id), 'the guest keeps the bed').toEqual([bed.id])
  expect((await stripeIntent(tap.paymentIntentId)).status, 'the intent is canceled at Stripe').toBe('canceled')
})

test('tap to pay: an abandoned collect (staff never polls, never cancels) stays in flight, recoverable', async () => {
  // The recovery sweep (apps/partner/app/api/cron/collect-reconcile) acts only on a DECIDED
  // outcome; an intent nobody tapped (`requires_payment_method`) is undecided → left alone, so a
  // tap that lands later can still be collected (a paid intent settles through the same path:
  // stripe-collect.integration.test.ts).
  const { site, bed, key, reservationId } = await seedFloor()
  const tap = await startTap(site.id, reservationId, key)
  backdate('Reservation', reservationId, { updatedAt: true }, 3)

  const sweep = await runCollectReconcile(site.id)
  expect(sweep.httpStatus, 'the recovery sweep ran').toBe(200)
  expect(sweep.body, 'the sweep looked at the sale and left it').toMatchObject({ checked: 1, undecided: 1 })

  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { invoices: true, items: { select: { id: true } } },
  })
  expect(r.status).toBe('processing')
  expect(r.paymentRef).toBe(`stripe_pi_${tap.paymentIntentId}`)
  expect(r.invoices.length).toBe(0)
  expect((await stripeIntent(tap.paymentIntentId)).status, 'the intent is still payable').toBe('requires_payment_method')
  expect((await publicAvailability(site.id, r.from, r.to)).find((a) => a.itemId === bed.id)?.available).toBe(false)

  // Staff finally closes the modal: the intent is canceled, the walk-in is cash again.
  expect(await cancelCollection(site.id, reservationId, key)).toMatchObject({ status: 'ok', paymentStatus: 'cash' })
  expect((await stripeIntent(tap.paymentIntentId)).status).toBe('canceled')
})

test.fixme('tap to pay: success settles with PARTNER + GUEST + processing invoices', async () => {
  // n/a on the server leg: the card is read by the Stripe Terminal SDK on the PHONE. Stripe's
  // test helper `terminal.readers.presentPaymentMethod` only drives server-driven readers
  // (smart readers / simulated readers), not Tap to Pay on a phone, so no intent created through
  // `collectReservationPayment` can be paid from a test. Settlement of a paid intent
  // (`stripe_pi_` ref, PARTNER = venue, GUEST PLATFORM = fee, B2B PLATFORM processing invoice,
  // no till entry) is covered by packages/data/src/stripe-collect.integration.test.ts.
})
