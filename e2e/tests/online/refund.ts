import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRentalItems, seedSeats, seedSite } from '../../support/seed'
import {
  cancelRentalOnItsPage,
  rentItemsAndPayNow,
} from '../../support/rental'
import { openManage } from '../../support/manage'
import { hydrated } from '../../support/pos'
import { bookAnonymousPaid, euro, expectPaidTicket, payNowHosted, reservationOfSite } from '../../support/booking'
import { emailsTo } from '../../support/outbox'
import { outboxAvailable, webhook } from '../../support/remote'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { cancelReservation, refundReservation } from '../../support/providers/terminal'
import { assertRefundCreditNotes, assertSettled, publicAvailability, publicRentalAvailability } from '../../support/invariants'

/**
 * <rail> / refund — the FULL refund leg on an online rail.
 *
 *   - CONSUMER: the only cancel control the user app has — "Cancel booking" on a rental's page
 *     (`cancelRentalBooking`).
 *   - PARTNER: `refundReservation` on the manage floor (it refunds and stamps `refundedAt`; the
 *     booking stays `complete`), then `cancelReservation` (frees the bed → `refunded`), for an
 *     online sunbed booking — only on a rail whose provider the partner app can reach (not the
 *     Viva stub, see below).
 *
 * A full refund returns everything the guest paid (venue amount + Sunbnb fee) at the provider
 * and settles the fee's books: a credit note against the GUEST fee invoice (negative PLATFORM
 * invoice, `credits_invoice_id` → the fee invoice). A canceled group's stock is free again.
 *
 * NOT covered, and why:
 *   - Sunbed consumer cancel: `cancelReservation` (apps/user/app/(app)/reservations/[id]/actions.ts) has
 *     no caller in the user app — nothing to click (fixme below).
 *   - Partner-side refund of a Viva ONLINE payment (`vso_`): the checkout stub's order store lives
 *     in the USER app's process, so the partner app (:3001) cannot see the order
 *     (`vivaAdapter.refund` → `getOrder` → "pending", no transaction → "Viva order has no
 *     transaction to refund"). Skipped on the stub rail; runs on the real test modes.
 */

const FEE = 0.6
const VENUE_TOTAL = 15 + 12
const SUNBED_PRICE = 10
const SUNBED_FEE = 0.49
const cents = (n: number | null | undefined) => Math.round((n ?? 0) * 100)

export function refundSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  /** Rent two items, pay on the hosted page, settle, then "Cancel booking" on the booking's page. */
  async function rentPayAndCancel(page: Page, context: BrowserContext, label: string, opts: { cancel?: boolean } = {}) {
    const site = await seedSite({
      provider: driver.partner,
      paid: true,
      price: 10,
      features: ['rentals'],
      fees: { 'equipment-rental': FEE },
      label: 'Refund',
    })
    const [kayak, board] = await seedRentalItems(site, [
      { name: 'E2E Kayak', pricePerDay: 15, totalQuantity: 3 },
      { name: 'E2E Paddleboard', pricePerDay: 12, totalQuantity: 2 },
    ])
    const anonId = await withAnonId(context)
    const email = guestEmail(label)

    await rentItemsAndPayNow(page, site.id, [kayak!.name, board!.name], email, { venueTotal: VENUE_TOTAL, fee: FEE })
    const checkout = await driver.onCheckout(page)
    await driver.pay(page)
    await expect(page).toHaveURL(/\/reservations\/rental\//, { timeout: 45_000 })
    const bookings = await prisma.rentalBooking.findMany({ where: { siteId: site.id }, orderBy: { id: 'asc' } })
    const ids = bookings.map((b) => b.id)
    await assertSettled({
      kind: 'rental-group',
      siteId: site.id,
      bookingIds: ids,
      paid: { venueAmount: VENUE_TOTAL, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
      guestEmail: email,
    })

    if (opts.cancel ?? true) {
      const outcome = await cancelRentalOnItsPage(page, ids[0]!, anonId)
      expect(outcome, 'the booking is canceled (the refund went through)').toBe('canceled')
    }
    return { site, kayak: kayak!, board: board!, email, checkout, bookings, ids }
  }

  test('guest cancels a paid rental: full refund incl. fee, GUEST credit note, one email @critical', async ({
    page,
    context,
  }) => {
    const { email, checkout, ids } = await rentPayAndCancel(page, context, `${rail}-refund`)

    // ── Status: the whole payment group is canceled ───────────────────────────
    const after = await prisma.rentalBooking.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
    for (const b of after) expect(b.status, `rental ${b.id} status`).toBe('canceled')

    // ── Books: the fee is credited to the guest, exactly once ─────────────────
    const invoices = await prisma.invoice.findMany({ where: { paymentRef: checkout.paymentRef } })
    const feeInvoice = invoices.find(
      (i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST' && i.creditsInvoiceId === null,
    )
    expect(feeInvoice, 'the GUEST fee invoice is kept').toBeTruthy()
    const creditNotes = invoices.filter((i) => i.creditsInvoiceId !== null)
    const guestCredit = creditNotes.filter((i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST')
    expect(guestCredit.length, 'exactly one GUEST credit note').toBe(1)
    expect(guestCredit[0]!.creditsInvoiceId, 'it rectifies the fee invoice').toBe(feeInvoice!.id)
    expect(cents(guestCredit[0]!.totalAmount), 'credit note total = −fee (cents)').toBe(-cents(FEE))
    const numbers = invoices.map((i) => i.invoiceNumber)
    expect(new Set(numbers).size, 'invoice numbers are unique').toBe(numbers.length)
    // The venue's own PARTNER invoice is credited too (one note, the amounts cancel out).
    await assertRefundCreditNotes({ paymentRef: checkout.paymentRef }, { venueAmount: VENUE_TOTAL, fee: FEE })

    // ── One cancellation email ────────────────────────────────────────────────
    const outbox = outboxAvailable('one "Rental Cancelled" email')
    if (outbox) {
      await expect
        .poll(() => emailsTo(email, /^Rental Cancelled/).length, { message: 'a cancellation email', timeout: 15_000 })
        .toBe(1)
    }

    // ── The money really went back at the provider ────────────────────────────
    if (driver.read) {
      // A direct read: the whole payment (venue amount + fee) is refunded.
      const provider = await driver.read(checkout.paymentRef)
      expect(cents(provider.amount), 'the provider charged venue total + fee').toBe(cents(VENUE_TOTAL + FEE))
      expect(provider.refunded, 'the provider reports the payment refunded in full').toBe(true)
      // The provider then notifies the product of the refund (the same webhook as every change).
      await webhook(driver, checkout.paymentRef, 'refunded')
      const notified = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
      for (const b of notified) {
        expect(['canceled', 'refunded'], `rental ${b.id} stays canceled / refunded, never revived`).toContain(b.status)
      }
      expect((await driver.read(checkout.paymentRef)).refunded, 'still refunded exactly once').toBe(true)
    } else {
      // No read endpoint (the stub): the webhook route acts only on the RE-FETCHED transaction
      // state, so a "Reversal Created" event moves the group to `refunded` only if the provider
      // reports the transaction refunded.
      await webhook(driver, checkout.paymentRef, 'refunded')
      const reversed = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
      for (const b of reversed) expect(b.status, 'the provider reports the payment refunded').toBe('refunded')
    }
    // …and the provider's event adds nothing to the books.
    expect(
      await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef, creditsInvoiceId: { not: null } } }),
    ).toBe(creditNotes.length)
    expect(
      await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef } }),
      'no invoice added by the refund notification',
    ).toBe(invoices.length)
    if (outbox) expect(emailsTo(email, /^Rental Cancelled/).length, 'still one cancellation email').toBe(1)
  })

  test('partner refunds a paid rental from the manage floor: full refund incl. fee, GUEST credit note, stock freed', async ({
    page,
    context,
  }) => {
    const { site, kayak, board, email, checkout, ids, bookings } = await rentPayAndCancel(page, context, `${rail}-refund-staff`, {
      cancel: false,
    })
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const outbox = outboxAvailable('no cancellation email on a staff refund')
    const mailsBefore = outbox ? emailsTo(email, /./).length : 0

    // Staff: manage floor -> Rentals -> the rental card -> Refund -> confirm.
    await openManage(page, site.id, key)
    const refund = page.getByTestId('rental-refund-button').first()
    await expect(refund, 'the paid rental is on the floor with a Refund button').toBeVisible({ timeout: 60_000 })
    await hydrated(refund)
    await refund.click()
    const dialog = page.getByTestId('rental-refund-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Refund this rental?')).toBeVisible()
    await expect(page.getByTestId('rental-refund-amount'), 'the dialog names the guest total').toContainText(euro(VENUE_TOTAL + FEE))
    await page.getByTestId('rental-refund-confirm').click()
    await expect(dialog).toHaveCount(0, { timeout: 60_000 })
    await expect(page.getByTestId('rental-refund-button'), 'the refunded rental is gone from the floor').toHaveCount(0, { timeout: 30_000 })

    // Every booking of the group is refunded (the partner path ends `refunded`, not `canceled`).
    const after = await prisma.rentalBooking.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
    for (const b of after) expect(b.status, `rental ${b.id} status`).toBe('refunded')

    // The provider: the whole payment (venue + fee) is back.
    if (driver.read) {
      const provider = await driver.read(checkout.paymentRef)
      expect(cents(provider.amount), 'the provider charged venue total + fee').toBe(cents(VENUE_TOTAL + FEE))
      expect(provider.refunded, 'the provider reports the payment refunded in full').toBe(true)
    }

    // Books: the GUEST fee invoice is credited once.
    const invoices = await prisma.invoice.findMany({ where: { paymentRef: checkout.paymentRef } })
    const feeInvoice = invoices.find((i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST' && i.creditsInvoiceId === null)
    expect(feeInvoice, 'the GUEST fee invoice is kept').toBeTruthy()
    const guestCredit = invoices.filter((i) => i.creditsInvoiceId !== null && i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST')
    expect(guestCredit.length, 'exactly one GUEST credit note').toBe(1)
    expect(guestCredit[0]!.creditsInvoiceId).toBe(feeInvoice!.id)
    expect(cents(guestCredit[0]!.totalAmount), 'credit note total = -fee (cents)').toBe(-cents(FEE))
    const numbers = invoices.map((i) => i.invoiceNumber)
    expect(new Set(numbers).size, 'invoice numbers are unique').toBe(numbers.length)
    await assertRefundCreditNotes({ paymentRef: checkout.paymentRef }, { venueAmount: VENUE_TOTAL, fee: FEE })

    // The provider's refund event adds nothing and revives nothing.
    await webhook(driver, checkout.paymentRef, 'refunded')
    for (const b of await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })) expect(b.status).toBe('refunded')
    expect(await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef } }), 'no invoice added by the notification').toBe(invoices.length)

    // Stock is available again.
    const stock = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
    expect(stock.find((s) => s.rentalItemId === kayak.id)?.availableQuantity, 'kayaks free again').toBe(3)
    expect(stock.find((s) => s.rentalItemId === board.id)?.availableQuantity, 'boards free again').toBe(2)

    // A staff refund sends NO cancellation email (the guest path does).
    if (outbox) {
      expect(emailsTo(email, /^Rental Cancelled/).length, 'no cancellation email on a staff refund').toBe(0)
      expect(emailsTo(email, /./).length, 'no email at all after the confirmation').toBe(mailsBefore)
    }
  })

  test('a canceled (refunded) rental frees its stock', async ({ page, context }) => {
    // REGRESSION (fixed in track 036; was:) gap G8 (failure test F13, fix M7). The public stock query
    // (apps/user/app/api/sites/[id]/rental-availability/route.ts:57) excludes bookings only by
    // `operationalStatus NOT IN ('returned', 'canceled')`; `cancelRentalBooking`
    // (apps/user/app/(app)/reservations/rental/[id]/actions.ts:119-128) writes the PAYMENT `status`
    // = 'canceled' and leaves `operationalStatus` at 'reserved'. Observed: after the guest canceled
    // and was refunded, 2 of 3 kayaks and 1 of 2 boards still read as available (the canceled units
    // stay "in use" for the booked day). Expected: 3 and 2.
    const { site, kayak, board, bookings } = await rentPayAndCancel(page, context, `${rail}-refund-stock`)
    const stock = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
    expect(stock.find((s) => s.rentalItemId === kayak.id)?.availableQuantity, 'kayaks free again').toBe(3)
    expect(stock.find((s) => s.rentalItemId === board.id)?.availableQuantity, 'boards free again').toBe(2)
  })

  test(`partner refunds and cancels an ONLINE ${driver.label} sunbed booking from the manage floor: full refund, fee credited, seat freed`, async ({
    page,
    context,
  }) => {
    // The Viva checkout stub's order store is per process (user app): the partner app's
    // `refundReservation` → `issueReservationRefund` → `vivaAdapter.refund` sees no order.
    test.skip(!driver.read, 'not testable on the Viva stub: the partner app cannot see a vso_ order of the user app')

    const site = await seedSite({ provider: driver.partner, paid: true, price: SUNBED_PRICE, fee: SUNBED_FEE })
    const seats = await seedSeats(site, 1)
    const email = guestEmail(`${rail}-partner-refund`)
    await withAnonId(context)
    const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
    await payNowHosted(page, site, venueAmount, site.fee)
    const checkout = await driver.onCheckout(page)
    const reservation = await reservationOfSite(site.id)
    await driver.pay(page)
    await expectPaidTicket(page, site, reservation.id, SUNBED_PRICE)
    await assertSettled({
      kind: 'reservation',
      id: reservation.id,
      paid: { venueAmount: SUNBED_PRICE, fee: SUNBED_FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
      guestEmail: email,
      seatIds: seats.map((s) => s.id),
    })

    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const refund = await refundReservation(site.id, seats[0]!.id, key)
    expect(refund, `refundReservation: ${JSON.stringify(refund)}`).toMatchObject({ status: 'ok' })

    const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id }, include: { invoices: true } })
    expect(r.refundedAt, 'the refund is stamped').not.toBeNull()
    expect(r.status, 'refunding alone does not free the bed').toBe('complete')
    const provider = await driver.read!(checkout.paymentRef)
    expect(cents(provider.amount), 'the provider charged venue price + fee').toBe(cents(SUNBED_PRICE + SUNBED_FEE))
    expect(provider.refunded, 'the provider reports the WHOLE payment refunded (venue price + fee)').toBe(true)
    const guestCredit = r.invoices.filter(
      (i) => i.creditsInvoiceId !== null && i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST',
    )
    expect(guestCredit.length, 'the fee is credited to the guest, once').toBe(1)
    expect(cents(guestCredit[0]!.totalAmount), 'credit note total = −fee (cents)').toBe(-cents(SUNBED_FEE))
    await assertRefundCreditNotes({ reservationId: reservation.id }, { venueAmount: SUNBED_PRICE, fee: SUNBED_FEE })
    // A second press refunds nothing more (idempotent).
    expect(await refundReservation(site.id, seats[0]!.id, key)).toMatchObject({ status: 'ok' })
    await assertRefundCreditNotes({ reservationId: reservation.id }, { venueAmount: SUNBED_PRICE, fee: SUNBED_FEE })
    expect((await driver.read!(checkout.paymentRef)).refunded, 'still refunded exactly once').toBe(true)

    // Cancel frees the bed; the terminal status says the money went back.
    const cancel = await cancelReservation(site.id, seats[0]!.id, key)
    expect(cancel, `cancelReservation: ${JSON.stringify(cancel)}`).toMatchObject({ status: 'ok' })
    const canceled = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })
    expect(canceled.status, 'canceled after a refund = refunded').toBe('refunded')
    const availability = await publicAvailability(site.id, r.from, r.to)
    expect(availability.find((a) => a.itemId === seats[0]!.id)?.available, 'the seat is bookable again').toBe(true)

    // The provider's refund notification changes nothing: no revival, no second credit note.
    await webhook(driver, checkout.paymentRef, 'refunded')
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id }, include: { invoices: true } })
    expect(after.status, 'still refunded after the notification').toBe('refunded')
    expect(after.invoices.length, 'no invoice added by the notification').toBe(r.invoices.length)
  })

  test.fixme(`signed-in guest cancels a paid ${driver.label} sunbed booking: refund incl. fee, seat freed`, async () => {
    // NOT REACHABLE IN A BROWSER: `cancelReservation` (apps/user/app/(app)/reservations/[id]/actions.ts:20)
    // has no caller in the user app (track 036 P0 finding). When a cancel control exists:
    // 1. signInGuest + book on a site of this rail + driver.pay → assertSettled.
    // 2. Cancel from /reservations/<id>.
    // 3. status `canceled` (or `refunded`), `refundedAt` stamped, seat free in publicAvailability().
    // 4. ONE credit note: PLATFORM → GUEST, −fee, credits the fee invoice.
    // 5. The provider reports the payment refunded (driver.read, or a reversal event on the stub).
  })
}
