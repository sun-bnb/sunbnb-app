import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedRentalItems, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { rentItemsAndPayNow } from '../../support/rental'
import { emailsTo } from '../../support/outbox'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubPay } from '../../support/providers/viva'
import { assertSettled, publicRentalAvailability } from '../../support/invariants'

/**
 * viva / refund — the FULL refund leg on the Viva rail, through the only consumer cancel the UI
 * has: "Cancel booking" on a rental's page (`cancelRentalBooking`).
 *
 * A full refund returns everything the guest paid (venue amount + Sunbnb fee) at the provider
 * and settles the fee's books: a credit note against the GUEST fee invoice (negative PLATFORM
 * invoice, `credits_invoice_id` → the fee invoice). The group is canceled and its stock is free.
 *
 * NOT covered here, and why:
 *   - Sunbed consumer cancel: `cancelReservation` (apps/user/app/reservations/[id]/actions.ts) has
 *     no caller in the user app — nothing to click (fixme below).
 *   - Partner-side refund of a Viva ONLINE payment (`vso_`): the checkout stub's order store lives
 *     in the USER app's process, so the partner app (:3001) cannot see the order
 *     (`vivaAdapter.refund` → `getOrder` → "pending", no transaction → "Viva order has no
 *     transaction to refund"). Untestable on the stub; covered for real on Mollie / Stripe.
 */

const FEE = 0.6
const VENUE_TOTAL = 15 + 12
const cents = (n: number | null | undefined) => Math.round((n ?? 0) * 100)

/** Rent two items, pay on the Viva page, settle, then "Cancel booking" on the booking's page. */
async function rentPayAndCancel(page: Page, context: BrowserContext, label: string) {
  const site = await seedSite({
    provider: 'viva',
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
  const checkout = await onStubCheckout(page)
  await stubPay(page)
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

  await page.goto(`/reservations/rental/${ids[0]}?anonId=${anonId}`)
  const cancel = page.getByRole('button', { name: 'Cancel booking' })
  await expect(cancel).toBeVisible({ timeout: 30_000 })
  await hydrated(cancel)
  await cancel.click()
  await expect(page.getByText('Canceled', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(cancel).toHaveCount(0)
  return { site, kayak: kayak!, board: board!, email, checkout, bookings, ids }
}

test('guest cancels a paid rental: full refund incl. fee, GUEST credit note, one email @critical', async ({
  page,
  context,
}) => {
  const { email, checkout, ids } = await rentPayAndCancel(page, context, 'viva-refund')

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

  // ── One cancellation email ────────────────────────────────────────────────
  await expect
    .poll(() => emailsTo(email, /^Rental Cancelled/).length, { message: 'a cancellation email', timeout: 15_000 })
    .toBe(1)

  // ── The money really went back at the provider ────────────────────────────
  // The webhook route acts only on the RE-FETCHED transaction state: a "Reversal Created" event
  // moves the group to `refunded` only if the (stub) provider reports the transaction refunded.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.reversed)).toEqual([200])
  const reversed = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
  for (const b of reversed) expect(b.status, 'the provider reports the payment refunded').toBe('refunded')
  // …and the provider's event adds nothing to the books.
  expect(
    await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef, creditsInvoiceId: { not: null } } }),
  ).toBe(creditNotes.length)
  expect(emailsTo(email, /^Rental Cancelled/).length, 'still one cancellation email').toBe(1)
})

test('a canceled (refunded) rental frees its stock', async ({ page, context }) => {
  // EXPECTED FAILURE — gap G8 (failure test F13, fix M7). The public stock query
  // (apps/user/app/api/sites/[id]/rental-availability/route.ts:57) excludes bookings only by
  // `operationalStatus NOT IN ('returned', 'canceled')`; `cancelRentalBooking`
  // (apps/user/app/reservations/rental/[id]/actions.ts:119-128) writes the PAYMENT `status`
  // = 'canceled' and leaves `operationalStatus` at 'reserved'. Observed: after the guest canceled
  // and was refunded, 2 of 3 kayaks and 1 of 2 boards still read as available (the canceled units
  // stay "in use" for the booked day). Expected: 3 and 2.
  // (The marker is conditional on exactly that reading.)
  const { site, kayak, board, bookings } = await rentPayAndCancel(page, context, 'viva-refund-stock')
  const stock = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
  test.fail(
    stock.find((s) => s.rentalItemId === kayak.id)?.availableQuantity === 2 &&
      stock.find((s) => s.rentalItemId === board.id)?.availableQuantity === 1,
    'G8: a canceled rental still counts as in use',
  )
  expect(stock.find((s) => s.rentalItemId === kayak.id)?.availableQuantity, 'kayaks free again').toBe(3)
  expect(stock.find((s) => s.rentalItemId === board.id)?.availableQuantity, 'boards free again').toBe(2)
})

test.fixme('signed-in guest cancels a paid Viva sunbed booking: refund incl. fee, seat freed', async () => {
  // NOT REACHABLE IN A BROWSER: `cancelReservation` (apps/user/app/reservations/[id]/actions.ts:20)
  // has no caller in the user app (track 036 P0 finding). When a cancel control exists:
  // 1. signInGuest + book on a viva site + stubPay → assertSettled.
  // 2. Cancel from /reservations/<id>.
  // 3. status `canceled` (or `refunded`), `refundedAt` stamped, seat free in publicAvailability().
  // 4. ONE credit note: PLATFORM → GUEST, −fee, credits the fee invoice.
  // 5. deliverWebhook(orderCode, VIVA_EVENT.reversed) → the provider reports it refunded.
})

test.fixme('partner refunds a Viva ONLINE (vso_) booking from the manage grid', async () => {
  // NOT TESTABLE ON THE STUB: the checkout stub's order store is per process (user app); the
  // partner app's `refundReservation` → `issueReservationRefund` → `vivaAdapter.refund` sees no
  // order ("Viva order has no transaction to refund"). Needs a real Viva demo account, or a
  // shared (file / DB backed) stub store.
})
