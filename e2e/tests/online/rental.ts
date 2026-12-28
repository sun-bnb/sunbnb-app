import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedRentalItems, seedSite } from '../../support/seed'
import { rentItemsAndPayNow } from '../../support/rental'
import { euro } from '../../support/booking'
import { expectProviderCharge } from '../../support/payables'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { assertSettled, publicRentalAvailability } from '../../support/invariants'
import { webhook } from '../../support/remote'

/**
 * <rail> / rental — online equipment rental from /sites/[id] (days mode), two items in ONE payment
 * on an online rail: the rail's checkout create (`kind: 'rental'`) → the hosted page → back on
 * `/payment/complete/rental` → the booking's page `/reservations/rental/[id]`.
 *
 * One payment → the fee once (snapshot on the lowest-id booking); the provider charges venue
 * total + fee. Settled: both bookings `complete` under one ref, PARTNER + GUEST invoices by that
 * ref, stock reduced, one "Equipment Rental Confirmed" email.
 */

const FEE = 0.6
const VENUE_TOTAL = 15 + 12

export function rentalSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  /** Two items in the cart → confirm step → "Pay now" → the hosted page → Pay → back. */
  async function rentAndPay(page: Page, context: BrowserContext, label: string) {
    const site = await seedSite({
      provider: driver.partner,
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

    const checkout = await driver.onCheckout(page)
    expectProviderCharge(checkout, VENUE_TOTAL, FEE)
    const bookings = await prisma.rentalBooking.findMany({ where: { siteId: site.id }, orderBy: { id: 'asc' } })
    expect(bookings.length, 'one booking per cart line').toBe(2)
    for (const b of bookings) {
      expect(b.anonId).toBe(anonId)
      expect(b.status, 'the bookings wait for the provider').toBe('processing')
      expect(b.paymentRef, 'one payment for the group').toBe(checkout.paymentRef)
    }

    await driver.pay(page)
    // /payment/complete/rental forwards to the booking's page once it is complete.
    await expect(page).toHaveURL(/\/reservations\/rental\/c[a-z0-9]{24}/, { timeout: 45_000 })
    return { site, kayak: kayak!, board: board!, anonId, email, checkout, bookings }
  }

  test(`guest rents two items in one ${driver.label} payment: fee once, stock reduced @critical`, async ({
    page,
    context,
  }) => {
    const { site, kayak, board, anonId, email, checkout, bookings } = await rentAndPay(page, context, `${rail}-rental`)

    const paid = {
      venueAmount: VENUE_TOTAL,
      fee: FEE,
      paymentRef: checkout.paymentRef,
      providerAmount: checkout.amount,
      refPrefix: driver.refPrefix,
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
    await webhook(driver, checkout.paymentRef, 'paid')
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
    // REGRESSION (fixed in track 036; was:) product gap on every redirect rail, no track gap id.
    // apps/user/app/(app)/payment/complete/rental/RentalCompletePage.tsx:43 forwards with
    // `router.push(`/reservations/rental/${bookingId}`)` — WITHOUT the anonId the complete page was
    // opened with — and apps/user/app/(app)/reservations/rental/[id]/page.tsx:42 requires `?anonId=` for
    // anyone not signed in. Observed: an anonymous guest who just paid lands on "No booking found".
    // Expected: their booking, "Paid" (the sunbed twin, payment/complete/CompleteView.tsx:62, does
    // append `&anonId=`).
    await rentAndPay(page, context, `${rail}-rental-land`)
    await expect(page).toHaveURL(/\/reservations\/rental\//, { timeout: 45_000 })
    await expect(page.getByText('Paid', { exact: true })).toBeVisible({ timeout: 30_000 })
  })
}
