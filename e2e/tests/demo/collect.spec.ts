import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRentalItems, seedSeats, seedSite } from '../../support/seed'
import { openManage, openRentOut, pickRentalItem, tapSeat } from '../../support/manage'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * demo / collect — the partner manage grid collects a walk-in's payment by card: staff create
 * the walk-in and pick "Card (QR)"; the guest would scan the QR and pay online. In demo mode the
 * collect completes by itself (a `pi_demo_` ref reads as paid on the modal's first status poll).
 *
 * A QR collect is an ONLINE payment by the guest, so the guest fee model applies: the modal
 * shows the GUEST total (venue + Sunbnb fee) and the fee line, and the booking settles with a
 * PARTNER invoice (venue) + a B2C PLATFORM invoice to the guest (fee) — and no till entry.
 *
 * Seed facts: a `SecurityToken` of the site owner with `resources` ⊇ ['all'] (`?key=`), seats
 * WITHOUT a sunbed group for a one-seat tap (a grouped seat defaults to the whole group), the
 * plan must grant ONLINE_PAYMENTS (else the modal says "Subscribe to start taking payments").
 */

const PRICE = 10
const FEE = 0.49

test('walk-in collected by Card (QR): modal shows venue + fee, settles with PARTNER + GUEST invoices @critical', async ({
  page,
  pageErrors,
}) => {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: FEE })
  const [bed] = await seedSeats(site, 1)
  const token = await seedManageToken(PARTNERS.demo)

  await openManage(page, site.id, token.id, bed!.id)
  await tapSeat(page, bed!.id, page.getByText('Walk-in — how are they paying?'))
  await page.getByRole('button', { name: 'Card (QR)', exact: true }).click()

  // The collect modal names what the GUEST pays: venue price + the Sunbnb service fee.
  await expect(page.getByText('💳 Collect payment')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Amount due')).toBeVisible()
  await expect(page.getByText(`€${(PRICE + FEE).toFixed(2)}`, { exact: true })).toBeVisible()
  await expect(page.getByText(`Includes Sunbnb service fee €${FEE.toFixed(2)}`)).toBeVisible()
  await expect(page.getByText('Demo mode — the payment completes automatically.')).toBeVisible()

  // Paid: the footer button turns from Close (abandon) into Done.
  const done = page.getByRole('button', { name: 'Done', exact: true })
  await expect(done).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText(/Paid\s*$/).last()).toBeVisible()
  await done.click()

  const reservation = await prisma.reservation.findFirstOrThrow({
    where: { siteId: site.id },
    include: { tillEntries: true },
  })
  expect(reservation.operationalStatus).toBe('walked-in')
  expect(reservation.userId, 'a walk-in is filed under the site owner').toBe(PARTNERS.demo.userId)
  expect(reservation.paymentRef).toMatch(/^pi_demo_/)
  expect(reservation.tillEntries.length, 'a card collect never touches the till').toBe(0)

  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: PRICE, fee: FEE },
    guestEmail: null,
    seatIds: [bed!.id],
  })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('walk-in RENTAL collected by card: guest total with fee, PARTNER + GUEST invoices', async ({ page }) => {
  // PRODUCT GAP (track 036 P0, 2026-12-05) — the DEMO branch of the walk-in rental card collect
  // is still on the legacy fee path (the same class as G12, fixed for reservations in track 035).
  // `collectRentalPayment`'s demo branch stamps the `pi_demo_` ref with NO guest-fee snapshot
  // (apps/partner/app/sites/[id]/manage/actions.ts:2377-2385); the live branch right below it
  // goes through `createRentalBookingMolliePayment`, which snapshots the fee and returns
  // `guestServiceFee` / `guestTotal` to the modal. So in demo mode:
  //   - the collect modal shows the venue amount only (no "Includes Sunbnb service fee" line),
  //   - `RentalBooking.guestServiceFee` stays NULL,
  //   - `processConfirmedRentalBooking` takes the NULL-snapshot (legacy) branch
  //     (packages/data/src/payment.ts:1333) and bills the fee to the VENUE as a B2B PLATFORM
  //     commission invoice instead of a B2C PLATFORM invoice to the guest.
  // Observed: guestServiceFee NULL. Expected (track 035: uniform across every payable and rail
  // except cash; the sunbed walk-in collect above already does this in demo mode): modal shows
  // venue + fee, snapshot written, GUEST invoice.
  test.fail()
  const RENTAL_FEE = 0.6
  const site = await seedSite({
    provider: 'demo',
    paid: true,
    price: PRICE,
    features: ['rentals'],
    fees: { 'equipment-rental': RENTAL_FEE },
    label: 'Rental',
  })
  const [kayak] = await seedRentalItems(site, [{ name: 'E2E Kayak', pricePerHour: 8, totalQuantity: 2 }])
  const token = await seedManageToken(PARTNERS.demo)

  await openManage(page, site.id, token.id)
  await openRentOut(page)
  await pickRentalItem(page, kayak!.name)
  await page.getByRole('button', { name: /More options/ }).click()
  await page.getByRole('button', { name: '💳 Card' }).click()
  await page.getByRole('button', { name: 'GO — €8.00 (Card)' }).click()

  await expect(page.getByText('💳 Collect payment')).toBeVisible({ timeout: 30_000 })
  // The modal closes itself once the demo payment lands, so read the booking from the DB.
  await expect
    .poll(async () => (await prisma.rentalBooking.findFirst({ where: { siteId: site.id } }))?.status, {
      message: 'the rental collect completes',
      timeout: 30_000,
    })
    .toBe('complete')
  const booking = await prisma.rentalBooking.findFirstOrThrow({ where: { siteId: site.id } })

  await assertSettled({
    kind: 'rental-group',
    siteId: site.id,
    bookingIds: [booking.id],
    paid: { venueAmount: 8, fee: RENTAL_FEE },
    guestEmail: null,
  })
})
