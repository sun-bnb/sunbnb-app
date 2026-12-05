import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRentalItems, seedSite } from '../../support/seed'
import { openManage, openRentOut, pickRentalItem } from '../../support/manage'
import { assertSettled } from '../../support/invariants'

/**
 * cash / rental — a walk-in equipment rental sold for cash from the manage page's Rentals view
 * ("+ Rent Out", 1 hour by default, cash by default).
 *
 * Settled: `RentalBooking.status = paid-in-cash`, already `picked-up`, no ref and no fee, ONE
 * un-voided till entry (`rental_booking_id`), a PARTNER receipt linked by
 * `payment_ref = cash-rental-<bookingId>` (Invoice has no rental column) and NO PLATFORM invoice.
 *
 * Seed facts: `Site.features` includes `'rentals'`, an active `RentalItem` with a price for the
 * duration, and — unlike the cash SEAT walk-in — the plan must grant ONLINE_PAYMENTS.
 */
test('cash walk-in rental: till entry + PARTNER receipt, no fee, no PLATFORM invoice', async ({ page, pageErrors }) => {
  const site = await seedSite({
    provider: 'demo',
    paid: true,
    price: 10,
    features: ['rentals'],
    fees: { 'equipment-rental': 0.6 },
    label: 'Rental',
  })
  const [kayak] = await seedRentalItems(site, [{ name: 'E2E Kayak', pricePerHour: 8, totalQuantity: 2 }])
  const token = await seedManageToken(PARTNERS.demo)

  await openManage(page, site.id, token.id)
  await openRentOut(page)
  await pickRentalItem(page, kayak!.name)
  await page.getByRole('button', { name: 'GO — €8.00', exact: true }).click()

  await expect
    .poll(async () => (await prisma.rentalBooking.findFirst({ where: { siteId: site.id } }))?.status, {
      message: 'the cash rental is recorded',
      timeout: 30_000,
    })
    .toBe('paid-in-cash')
  const booking = await prisma.rentalBooking.findFirstOrThrow({ where: { siteId: site.id } })
  expect(booking.operationalStatus).toBe('picked-up')
  expect(booking.rentalItemId).toBe(kayak!.id)
  expect(booking.durationType).toBe('hours')

  await assertSettled({ kind: 'cash-rental', id: booking.id, venueAmount: 8 })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
