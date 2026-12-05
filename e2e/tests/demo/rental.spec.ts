import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedRentalItems, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { euro } from '../../support/booking'
import { assertSettled, publicRentalAvailability } from '../../support/invariants'

/**
 * demo / rental — online equipment rental from /sites/[id] (the Equipment view of the booking
 * funnel), DAYS mode: two different items in ONE payment.
 *
 * One payment → the Sunbnb fee ONCE, snapshotted on the lowest-id booking only. There is no
 * group column: the group is every `RentalBooking` sharing the `paymentRef`, and both invoices
 * (PARTNER = venue total, B2C PLATFORM to the guest = the fee) link by that ref. One
 * "Equipment Rental Confirmed" email per group. In demo mode the pay step is inline: the funnel
 * shows "Booking confirmed" and stays on /sites/[id]; the booking's own page is
 * /reservations/rental/[id].
 *
 * Seed facts: `Site.features` includes `'rentals'` (alone → Equipment is the default view);
 * `rentalPaymentType ?? type` must be `'paid'`; `RentalItem` rows priced per DAY only pin the
 * funnel to days mode (no working hours needed); the fee is the `equipment-rental` service code;
 * the plan must grant ONLINE_PAYMENTS.
 */

const FEE = 0.6

test('guest rents two items for a day in one payment: fee once, stock reduced @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const site = await seedSite({
    provider: 'demo',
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
  const email = guestEmail('rental')
  const venueTotal = 15 + 12
  const guestTotal = venueTotal + FEE

  await page.goto(`/sites/${site.id}`)
  const add = (name: string) => page.getByRole('button', { name: `Add ${name}`, exact: true }).filter({ visible: true })
  await expect(add(kayak!.name)).toBeVisible({ timeout: 45_000 })
  await hydrated(add(kayak!.name))
  await expect(page.getByText('€15 per day').filter({ visible: true })).toBeVisible()
  await add(kayak!.name).click()
  await add(board!.name).click()

  // The Reserve button already carries the guest total (venue + fee).
  const reserve = page.getByRole('button', { name: `Reserve · ${euro(guestTotal)}` }).filter({ visible: true })
  await expect(reserve).toBeVisible()
  await reserve.click()

  // BEFORE paying: subtotal, the Sunbnb fee as its own line, and the total.
  const form = page.locator('form').filter({ has: page.locator('#guest-email') }).filter({ visible: true })
  await expect(form.getByRole('heading', { name: 'Confirm your booking' })).toBeVisible()
  const row = (label: string) => form.locator('div').filter({ hasText: new RegExp(`^${label}€[0-9.]+$`) })
  await expect(row('Subtotal')).toHaveText(`Subtotal${euro(venueTotal)}`)
  await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${euro(FEE)}`)
  await expect(row('Total')).toHaveText(`Total${euro(guestTotal)}`)

  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: 'Pay now', exact: true }).click()
  await expect(page.getByText('Booking confirmed').filter({ visible: true })).toBeVisible({ timeout: 45_000 })

  const bookings = await prisma.rentalBooking.findMany({ where: { siteId: site.id }, orderBy: { id: 'asc' } })
  expect(bookings.length, 'one booking per cart line').toBe(2)
  for (const b of bookings) {
    expect(b.anonId).toBe(anonId)
    expect(b.guestEmail).toBe(email)
    expect(b.durationType).toBe('days')
    expect(b.paymentRef).toMatch(/^pi_demo_/)
  }
  expect(new Set(bookings.map((b) => b.paymentRef)).size, 'one payment for the group').toBe(1)

  await assertSettled({
    kind: 'rental-group',
    siteId: site.id,
    bookingIds: bookings.map((b) => b.id),
    paid: { venueAmount: venueTotal, fee: FEE },
    guestEmail: email,
  })
  // Stock, spelled out: 1 of 3 kayaks and 1 of 2 boards are out for the booked day.
  const stock = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
  expect(stock.find((s) => s.rentalItemId === kayak!.id)?.availableQuantity).toBe(2)
  expect(stock.find((s) => s.rentalItemId === board!.id)?.availableQuantity).toBe(1)

  // The booking's own page shows what the guest paid for the group.
  const feeBooking = bookings.find((b) => b.guestServiceFee !== null)!
  await page.goto(`/reservations/rental/${feeBooking.id}?anonId=${anonId}`)
  await expect(page.getByText('Paid', { exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(`incl. ${euro(FEE)} Sunbnb service fee`)).toBeVisible()
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
