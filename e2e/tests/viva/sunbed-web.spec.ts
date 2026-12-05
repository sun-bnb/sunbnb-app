import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite, type SeatHandle, type SiteHandle } from '../../support/seed'
import { bookAnonymousPaid, expectPaidTicket, payNowHosted, reservationOfSite } from '../../support/booking'
import {
  VIVA_EVENT,
  deliverWebhook,
  onStubCheckout,
  stubPay,
  type StubCheckout,
} from '../../support/providers/viva'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * viva / sunbed-web — a paid sunbed booking from /sites/[id] on the Viva rail (the in-repo Smart
 * Checkout stub): "Pay now" → `POST /api/payment/create` → the hosted page → back.
 *
 * Guest-paid fee (track 035): the provider charges venue price + Sunbnb fee (the stub page shows
 * the amount), the ISV amount is the fee. Settled: `vso_<orderCode>` ref, `paymentAmount` = venue
 * amount, `guestServiceFee` = the snapshot, one PARTNER invoice + one B2C PLATFORM invoice to the
 * guest, the seat held, one confirmation email.
 *
 * Three ways the payment gets confirmed — each must settle the booking on its own:
 *   1. return + webhook  (the normal case; the webhook lands after the return route confirmed),
 *   2. webhook only      (the guest pays and never comes back),
 *   3. return only       (no webhook is ever delivered).
 */

const PRICE = 10
const FEE = 0.49

async function seedPaid(): Promise<{ site: SiteHandle; seats: SeatHandle[] }> {
  const site = await seedSite({ provider: 'viva', paid: true, price: PRICE, fee: FEE })
  return { site, seats: await seedSeats(site, 1) }
}

/** Book anonymously and get as far as the stub hosted page. */
async function bookToCheckout(page: Page, context: BrowserContext, site: SiteHandle, email: string) {
  const anonId = await withAnonId(context)
  const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
  await payNowHosted(page, venueAmount, site.fee)
  const checkout = await onStubCheckout(page)
  const reservation = await reservationOfSite(site.id)
  expect(reservation.anonId).toBe(anonId)
  expect(reservation.status, 'the booking waits for the provider').toBe('processing')
  expect(reservation.paymentRef, 'the ref is the Viva order').toBe(checkout.paymentRef)
  expect(reservation.guestServiceFee, 'the fee is snapshotted with the ref').toBe(FEE)
  return { anonId, reservation, checkout }
}

async function settled(site: SiteHandle, seats: SeatHandle[], id: string, checkout: StubCheckout, email: string) {
  await assertSettled({
    kind: 'reservation',
    id,
    paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
}

test('guest pays on the Viva page and returns: ticket, then the webhook changes nothing @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const { site, seats } = await seedPaid()
  const email = guestEmail('viva')
  const { reservation, checkout } = await bookToCheckout(page, context, site, email)
  expect(checkout.amount, 'the provider charges venue price + fee').toBe(PRICE + FEE)

  await stubPay(page)
  await expectPaidTicket(page, site, reservation.id, PRICE)
  await settled(site, seats, reservation.id, checkout, email)

  // The webhook arrives after the return route already confirmed: a no-op.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  await settled(site, seats, reservation.id, checkout, email)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('webhook only: the guest pays and never comes back', async ({ page, context }) => {
  const { site, seats } = await seedPaid()
  const email = guestEmail('viva-wh')
  const { anonId, reservation, checkout } = await bookToCheckout(page, context, site, email)

  // The guest pays, but the browser never reaches the return route (tab closed / connection lost).
  await stubPay(page, { returns: false })
  await page.waitForTimeout(1_500)
  const waiting = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })
  expect(waiting.status, 'paid at the provider, nothing confirmed yet').toBe('processing')
  expect(await prisma.invoice.count({ where: { reservationId: reservation.id } })).toBe(0)

  // Viva's "Transaction Payment Created" event is the only confirmation.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  await settled(site, seats, reservation.id, checkout, email)

  // Later the guest opens the ticket from another tab.
  await page.goto(`/reservations/${reservation.id}?anonId=${anonId}`)
  await expectPaidTicket(page, site, reservation.id, PRICE)
})

test('return only: no webhook is ever delivered', async ({ page, context }) => {
  const { site, seats } = await seedPaid()
  const email = guestEmail('viva-ret')
  const { reservation, checkout } = await bookToCheckout(page, context, site, email)

  await stubPay(page)
  await expectPaidTicket(page, site, reservation.id, PRICE)
  await settled(site, seats, reservation.id, checkout, email)
})
