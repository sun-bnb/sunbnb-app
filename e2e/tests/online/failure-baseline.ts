import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite, type SeatHandle, type SiteHandle } from '../../support/seed'
import { bookAnonymousPaid, expectPaidTicket, payNowHosted, reservationOfSite } from '../../support/booking'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { CONFIRMATION_SUBJECT, emailsTo } from '../../support/outbox'
import { assertNoOrphans, assertSettled, publicAvailability } from '../../support/invariants'

/**
 * <rail> / failure-baseline — the failure and replay cases that must already hold today
 * (track 036 F24, F17/F18 baseline) on an online rail, for a sunbed booking.
 *
 *   - The payment ends without money (`RailDriver.fail`: declined on the Viva stub; the guest
 *     backing out = `canceled` on Mollie) → `payment_failed`, the seat is free again, no invoice,
 *     no email; by the return-page poll, and by the webhook alone when the guest never returns.
 *   - Mollie only: a declined attempt leaves the hosted payment OPEN (the guest is put back on
 *     the method list) — nothing fails, the retry pays and settles.
 *   - The same "paid" webhook delivered three times → still exactly one PARTNER + one GUEST
 *     invoice and one confirmation email.
 *   - Three "paid" webhooks AT ONCE → invoices stay exactly-once; the confirmation EMAIL does not
 *     (gap G14) — an expected failure, kept apart so the invoice assertions still run.
 */

const PRICE = 10
const FEE = 0.49

export function failureBaselineSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  async function bookToCheckout(page: Page, context: BrowserContext, label: string) {
    const site: SiteHandle = await seedSite({ provider: driver.partner, paid: true, price: PRICE, fee: FEE })
    const seats: SeatHandle[] = await seedSeats(site, 1)
    const email = guestEmail(label)
    const anonId = await withAnonId(context)
    const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
    await payNowHosted(page, site, venueAmount, site.fee)
    const checkout = await driver.onCheckout(page)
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

  test(`${driver.failLabel}, guest returns: payment_failed, seat freed, no invoice @critical`, async ({
    page,
    context,
  }) => {
    const { seats, email, reservation } = await bookToCheckout(page, context, `${rail}-fail`)

    // The return route confirms only a PAID transaction; the failure is picked up by the status
    // poll of the page the guest lands on (/payment/complete → GET /api/reservations/[id]).
    await driver.fail(page)
    await expect(page).toHaveURL(new RegExp(`/payment/complete\\?reservationId=${reservation.id}`), { timeout: 45_000 })
    await assertFailed(reservation.id, seats[0]!.id, email)
    await expect(page, 'a failed payment never forwards to the ticket').not.toHaveURL(/\/reservations\//)
  })

  test(`${driver.failLabel}, guest never returns: the webhook alone fails the booking`, async ({
    page,
    context,
  }) => {
    const { seats, email, reservation, checkout } = await bookToCheckout(page, context, `${rail}-fail-wh`)

    await driver.fail(page, { returns: false })
    await page.waitForTimeout(1_000)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })).status).toBe('processing')

    expect(await driver.deliver(checkout.paymentRef, 'failed')).toEqual([200])
    await assertFailed(reservation.id, seats[0]!.id, email)
    // Replays change nothing.
    expect(await driver.deliver(checkout.paymentRef, 'failed', { times: 2 })).toEqual([200, 200])
    await assertFailed(reservation.id, seats[0]!.id, email)
  })

  test('a declined attempt the hosted page lets the guest retry: nothing fails, the retry pays and settles', async ({
    page,
    context,
  }) => {
    test.skip(!driver.declineAndStay, `a decline is final on the ${driver.label} hosted page (no retry on the same payment)`)
    const { site, seats, email, reservation, checkout } = await bookToCheckout(page, context, `${rail}-retry`)

    // Declined once: the provider keeps the SAME payment open, so nothing may fail the booking —
    // not the provider's webhook for the attempt, not a status poll.
    await driver.declineAndStay!(page)
    expect(await driver.deliver(checkout.paymentRef, 'failed')).toEqual([200])
    const waiting = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })
    expect(waiting.status, 'the booking still waits for the provider').toBe('processing')
    expect(waiting.paymentRef, 'the same payment').toBe(checkout.paymentRef)

    // The guest tries again on the hosted page and pays.
    await driver.pay(page)
    await expectPaidTicket(page, site, reservation.id, PRICE)
    await assertSettled({
      kind: 'reservation',
      id: reservation.id,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
      guestEmail: email,
      seatIds: seats.map((s) => s.id),
    })
    await assertNoOrphans(site.id)
  })

  test('a webhook for an order the provider has not resolved is ignored', async ({ page, context }) => {
    const { reservation, checkout } = await bookToCheckout(page, context, `${rail}-early`)
    // The body is never trusted: the route re-fetches the transaction, which is still pending.
    expect(await driver.deliver(checkout.paymentRef, 'paid')).toEqual([200])
    const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id }, include: { invoices: true } })
    expect(r.status, 'a forged "paid" event confirms nothing').toBe('processing')
    expect(r.invoices.length).toBe(0)
  })

  test('the same paid webhook three times in a row: one PARTNER + one GUEST invoice, one email', async ({
    page,
    context,
  }) => {
    const { site, seats, email, reservation, checkout } = await bookToCheckout(page, context, `${rail}-dup`)
    await driver.pay(page, { returns: false })

    expect(await driver.deliver(checkout.paymentRef, 'paid', { times: 3 })).toEqual([200, 200, 200])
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
      const { site, seats, email, reservation, checkout } = await bookToCheckout(page, context, `${rail}-race`)
      await driver.pay(page, { returns: false })

      const statuses = await driver.deliver(checkout.paymentRef, 'paid', { times: 3, concurrent: true })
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
      // REGRESSION (fixed in track 036; was:) gap G14 (fix M9). `processConfirmedReservation`
      // (packages/data/src/payment.ts:1120) sends the confirmation whenever the call got past the
      // idempotency read at :921 (status / invoices as they were BEFORE its transaction), not only
      // when THIS call performed the transition. Three concurrent confirmations all pass the read;
      // the invoicing transaction is serialised and stays exactly-once (the twin test above), but
      // each call then emails: observed 3 "Booking Confirmed" emails, expected 1 (2026-12-05).
      // The same happens with two concurrent hits of the return route. Remove the marker with M9.
      // (The marker is conditional on "more than one", so a MISSING email shows up red.)
      const { email, reservation, checkout } = await bookToCheckout(page, context, `${rail}-race-mail`)
      await driver.pay(page, { returns: false })

      await driver.deliver(checkout.paymentRef, 'paid', { times: 3, concurrent: true })
      await expect
        .poll(async () => (await prisma.reservation.findUnique({ where: { id: reservation.id } }))?.status)
        .toBe('complete')
      await page.waitForTimeout(2_000)
      const sent = emailsTo(email, CONFIRMATION_SUBJECT).length
      expect(sent, 'exactly ONE confirmation email').toBe(1)
    })
  })
}
