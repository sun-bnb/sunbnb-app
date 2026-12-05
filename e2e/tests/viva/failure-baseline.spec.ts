import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite, type SeatHandle, type SiteHandle } from '../../support/seed'
import { bookAnonymousPaid, payNowHosted, reservationOfSite } from '../../support/booking'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubFail, stubPay } from '../../support/providers/viva'
import { CONFIRMATION_SUBJECT, emailsTo } from '../../support/outbox'
import { assertNoOrphans, assertSettled, publicAvailability } from '../../support/invariants'

/**
 * viva / failure-baseline — the failure and replay cases that must already hold today
 * (track 036 F24, F17/F18 baseline) on the Viva stub rail, for a sunbed booking.
 *
 *   - Declined at the provider → `payment_failed`, the seat is free again, no invoice, no email;
 *     by the return-page poll, and by the webhook alone when the guest never returns.
 *   - The same "paid" webhook delivered three times → still exactly one PARTNER + one GUEST
 *     invoice and one confirmation email.
 *   - Three "paid" webhooks AT ONCE → invoices stay exactly-once; the confirmation EMAIL does not
 *     (gap G14) — an expected failure, kept apart so the invoice assertions still run.
 */

const PRICE = 10
const FEE = 0.49

async function bookToCheckout(page: Page, context: BrowserContext, label: string) {
  const site: SiteHandle = await seedSite({ provider: 'viva', paid: true, price: PRICE, fee: FEE })
  const seats: SeatHandle[] = await seedSeats(site, 1)
  const email = guestEmail(label)
  const anonId = await withAnonId(context)
  const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
  await payNowHosted(page, venueAmount, site.fee)
  const checkout = await onStubCheckout(page)
  const reservation = await reservationOfSite(site.id)
  expect(reservation.paymentRef).toBe(checkout.paymentRef)
  return { site, seats, email, anonId, reservation, checkout }
}

/** A failed online booking: `payment_failed`, no invoice, no confirmation email, the seat free. */
async function assertFailed(reservationId: string, seatId: string, email: string): Promise<void> {
  await expect
    .poll(async () => (await prisma.reservation.findUnique({ where: { id: reservationId } }))?.status, {
      message: 'the booking is marked payment_failed',
      timeout: 30_000,
    })
    .toBe('payment_failed')
  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { invoices: true } })
  expect(r.invoices.length, 'no invoice for a failed payment').toBe(0)
  expect(await prisma.invoice.count({ where: { paymentRef: r.paymentRef ?? '-' } }), 'no invoice under the ref').toBe(0)
  const availability = await publicAvailability(r.siteId, r.from, r.to)
  expect(availability.find((a) => a.itemId === seatId)?.available, 'the seat is bookable again').toBe(true)
  expect(emailsTo(email, CONFIRMATION_SUBJECT).length, 'no confirmation email').toBe(0)
}

test('declined at the provider, guest returns: payment_failed, seat freed, no invoice @critical', async ({
  page,
  context,
}) => {
  const { seats, email, reservation } = await bookToCheckout(page, context, 'viva-fail')

  // The return route confirms only a PAID transaction; the failure is picked up by the status
  // poll of the page the guest lands on (/payment/complete → GET /api/reservations/[id]).
  await stubFail(page)
  await expect(page).toHaveURL(new RegExp(`/payment/complete\\?reservationId=${reservation.id}`), { timeout: 45_000 })
  await assertFailed(reservation.id, seats[0]!.id, email)
  await expect(page, 'a failed payment never forwards to the ticket').not.toHaveURL(/\/reservations\//)
})

test('declined at the provider, guest never returns: the webhook alone fails the booking', async ({
  page,
  context,
}) => {
  const { seats, email, reservation, checkout } = await bookToCheckout(page, context, 'viva-fail-wh')

  await stubFail(page, { returns: false })
  await page.waitForTimeout(1_000)
  expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status).toBe('processing')

  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.failed)).toEqual([200])
  await assertFailed(reservation.id, seats[0]!.id, email)
  // Replays change nothing.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.failed, { times: 2 })).toEqual([200, 200])
  await assertFailed(reservation.id, seats[0]!.id, email)
})

test('a webhook for an order the provider has not resolved is ignored', async ({ page, context }) => {
  const { reservation, checkout } = await bookToCheckout(page, context, 'viva-early')
  // The body is never trusted: the route re-fetches the transaction, which is still pending.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id }, include: { invoices: true } })
  expect(r.status, 'a forged "paid" event confirms nothing').toBe('processing')
  expect(r.invoices.length).toBe(0)
})

test('the same paid webhook three times in a row: one PARTNER + one GUEST invoice, one email', async ({
  page,
  context,
}) => {
  const { site, seats, email, reservation, checkout } = await bookToCheckout(page, context, 'viva-dup')
  await stubPay(page, { returns: false })

  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid, { times: 3 })).toEqual([200, 200, 200])
  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
})

test.describe('three paid webhooks at the same time', () => {
  test('invoices stay exactly-once: one PARTNER + one GUEST', async ({ page, context }) => {
    const { site, seats, email, reservation, checkout } = await bookToCheckout(page, context, 'viva-race')
    await stubPay(page, { returns: false })

    const statuses = await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid, { times: 3, concurrent: true })
    expect(statuses, 'every delivery is acknowledged').toEqual([200, 200, 200])
    await assertSettled({
      kind: 'reservation',
      id: reservation.id,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
      guestEmail: email,
      checkEmail: false, // counted by the twin test below
      seatIds: seats.map((s) => s.id),
    })
    await assertNoOrphans(site.id)
  })

  test('exactly one confirmation email', async ({ page, context }) => {
    // EXPECTED FAILURE — gap G14 (fix M9). `processConfirmedReservation`
    // (packages/data/src/payment.ts:1120) sends the confirmation whenever the call got past the
    // idempotency read at :921 (status / invoices as they were BEFORE its transaction), not only
    // when THIS call performed the transition. Three concurrent confirmations all pass the read;
    // the invoicing transaction is serialised and stays exactly-once (the twin test above), but
    // each call then emails: observed 3 "Booking Confirmed" emails, expected 1 (2026-12-05).
    // The same happens with two concurrent hits of the return route. Remove the marker with M9.
    // (The marker is conditional on "more than one", so a MISSING email shows up red.)
    const { email, reservation, checkout } = await bookToCheckout(page, context, 'viva-race-mail')
    await stubPay(page, { returns: false })

    await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid, { times: 3, concurrent: true })
    await expect
      .poll(async () => (await prisma.reservation.findUnique({ where: { id: reservation.id } }))?.status)
      .toBe('complete')
    await page.waitForTimeout(2_000)
    const sent = emailsTo(email, CONFIRMATION_SUBJECT).length
    test.fail(sent > 1, 'G14: one confirmation email per concurrent confirmation')
    expect(sent, 'exactly ONE confirmation email').toBe(1)
  })
})
