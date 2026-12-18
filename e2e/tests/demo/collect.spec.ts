import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRentalItems, seedSeats, seedSite, seedVivaTerminal } from '../../support/seed'
import { openManage, openRentOut, pickRentalItem, tapSeat } from '../../support/manage'
import { assertCollectRolledBack, assertNoOrphans, assertSettled } from '../../support/invariants'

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
  // Regression (track 036 P0): the demo branch of `collectRentalPayment` once stamped the demo
  // ref without the guest-fee snapshot, so the walk-in rental was invoiced as a legacy payable.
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

test('Card on a free seat, then closing the method chooser: the seat is free again, no message', async ({ page, pageErrors }) => {
  // Founder 2026-12-17: closing the collect modal before a method is chosen leaves the seat exactly
  // as it was (the card walk-in is rolled back), and is NOT an error: no "Payment didn't go through".
  // A registered terminal makes the modal ask "How is the guest paying?" first (a site without one
  // goes straight to the QR, so there is no chooser to close).
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: FEE })
  const [bed] = await seedSeats(site, 1)
  await seedVivaTerminal(site)
  const token = await seedManageToken(PARTNERS.demo)

  await openManage(page, site.id, token.id, bed!.id)
  await tapSeat(page, bed!.id, page.getByText('Walk-in — how are they paying?'))
  await page.getByRole('button', { name: 'Card (QR)', exact: true }).click()
  await expect(page.getByText('How is the guest paying?')).toBeVisible({ timeout: 30_000 })
  const created = await prisma.reservation.findFirstOrThrow({ where: { siteId: site.id } })
  expect(created.collectRollback, 'the card walk-in is rollback-marked while the chooser is open').toMatchObject({ mode: 'delete' })

  await page.getByRole('button', { name: 'Close', exact: true }).click()

  // The seat's previous view: Cash / Card again, the grey line, no failure message.
  await expect(page.getByText('How is the guest paying?')).toHaveCount(0, { timeout: 30_000 })
  await expect(page.getByText('Walk-in — how are they paying?')).toBeVisible()
  await expect(page.getByText("Payment didn't go through")).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Cash', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Card (QR)', exact: true })).toBeVisible()

  await assertCollectRolledBack({ siteId: site.id, reservationId: created.id, seatIds: [bed!.id], from: created.from, to: created.to })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
