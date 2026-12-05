import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedRentalItems, seedSite } from '../../support/seed'
import { rentItemsAndPayNow } from '../../support/rental'
import { euro } from '../../support/booking'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubPay } from '../../support/providers/viva'
import { assertSettled, publicRentalAvailability } from '../../support/invariants'

/**
 * viva / rental — online equipment rental from /sites/[id] (days mode), two items in ONE payment
 * on the Viva rail: `POST /api/payment/create { kind: 'rental' }` → the hosted page → the return
 * route → `/payment/complete/rental` → the booking's page `/reservations/rental/[id]`.
 *
 * One payment → the fee once (snapshot on the lowest-id booking); the provider charges venue
 * total + fee. Settled: both bookings `complete` under one `vso_` ref, PARTNER + GUEST invoices
 * by that ref, stock reduced, one "Equipment Rental Confirmed" email.
 */

const FEE = 0.6

const VENUE_TOTAL = 15 + 12
const GUEST_TOTAL = VENUE_TOTAL + FEE

/** Two items in the cart → confirm step → "Pay now" → the Viva page → Pay → the return redirect. */
async function rentAndPayOnViva(page: Page, context: BrowserContext, label: string) {
  const site = await seedSite({
    provider: 'viva',
    paid: true,
    price: 10,
    features: ['rentals'],
    fees: { 'equipment-rental': FEE },
    label: 'Rental',
  })
  const [kayak, board] = await seedRentalItems(site, [
    { name: 'E2E Kayak', pricePerDay: 15, totalQuantity: 3 },
    { name: 'E2E Paddleboard', pricePerDay: 12, totalQuantity: 2 },
  ])
  const anonId = await withAnonId(context)
  const email = guestEmail(label)

  await rentItemsAndPayNow(page, site.id, [kayak!.name, board!.name], email, { venueTotal: VENUE_TOTAL, fee: FEE })

  const checkout = await onStubCheckout(page)
  expect(checkout.amount, 'the provider charges venue total + fee').toBe(GUEST_TOTAL)
  const bookings = await prisma.rentalBooking.findMany({ where: { siteId: site.id }, orderBy: { id: 'asc' } })
  expect(bookings.length, 'one booking per cart line').toBe(2)
  for (const b of bookings) {
    expect(b.anonId).toBe(anonId)
    expect(b.status, 'the bookings wait for the provider').toBe('processing')
    expect(b.paymentRef, 'one payment for the group').toBe(checkout.paymentRef)
  }

  await stubPay(page)
  // Return route → /payment/complete/rental → forwarded to the booking's page once it is complete.
  await expect(page).toHaveURL(/\/reservations\/rental\/c[a-z0-9]{24}/, { timeout: 45_000 })
  return { site, kayak: kayak!, board: board!, anonId, email, checkout, bookings }
}

test('guest rents two items in one Viva payment: fee once, stock reduced @critical', async ({ page, context }) => {
  const { site, kayak, board, anonId, email, checkout, bookings } = await rentAndPayOnViva(page, context, 'viva-rental')

  const paid = {
    venueAmount: VENUE_TOTAL,
    fee: FEE,
    paymentRef: checkout.paymentRef,
    providerAmount: checkout.amount,
    refPrefix: 'vso_',
  }
  const group = {
    kind: 'rental-group' as const,
    siteId: site.id,
    bookingIds: bookings.map((b) => b.id),
    paid,
    guestEmail: email,
  }
  await assertSettled(group)
  const stock = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
  expect(stock.find((s) => s.rentalItemId === kayak.id)?.availableQuantity).toBe(2)
  expect(stock.find((s) => s.rentalItemId === board.id)?.availableQuantity).toBe(1)

  // A late webhook changes nothing (no second invoice, no second email).
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  await assertSettled(group)

  // The fee-carrying booking's page (opened WITH the anonId) shows what the guest paid for the group.
  const feeBooking = (await prisma.rentalBooking.findMany({ where: { siteId: site.id } })).find(
    (b) => b.guestServiceFee !== null,
  )!
  await page.goto(`/reservations/rental/${feeBooking.id}?anonId=${anonId}`)
  await expect(page.getByText('Paid', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(`incl. ${euro(FEE)} Sunbnb service fee`)).toBeVisible()
})

test('an anonymous guest lands on their booking after paying', async ({ page, context }) => {
  // EXPECTED FAILURE — product gap on every redirect rail, no track gap id.
  // apps/user/app/payment/complete/rental/RentalCompletePage.tsx:43 forwards with
  // `router.push(`/reservations/rental/${bookingId}`)` — WITHOUT the anonId the complete page was
  // opened with — and apps/user/app/reservations/rental/[id]/page.tsx:42 requires `?anonId=` for
  // anyone not signed in. Observed: an anonymous guest who just paid lands on "No booking found".
  // Expected: their booking, "Paid" (the sunbed twin, payment/complete/CompleteView.tsx:62, does
  // append `&anonId=`). (The marker is conditional on that exact screen.)
  await rentAndPayOnViva(page, context, 'viva-rental-land')
  await page.waitForLoadState('networkidle')
  test.fail(await page.getByText('No booking found').isVisible(), 'the anonId is dropped on the way to the booking page')
  await expect(page.getByText('Paid', { exact: true })).toBeVisible({ timeout: 10_000 })
})
