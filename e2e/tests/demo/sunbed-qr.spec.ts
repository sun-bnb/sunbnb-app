import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite } from '../../support/seed'
import { continueToConfirm, euro, openSite, paymentRefOf, reservationOfSite } from '../../support/booking'
import { expectSeatPageReady, payDemoAtPos, pickBedOnVenueMap } from '../../support/pos'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * demo / sunbed-qr — every QR / POS entry point ends in a paid demo booking.
 *
 *   /q/[site]/[unit]           canonical seat QR (the card on a lounger; keyed by unit address)
 *   /q/[site]                  canonical venue QR (the map of beds)
 *   /sites/[id]/pos/[itemId]   legacy seat QR  → redirects to the canonical one when the site has
 *                              a code AND the unit an address; renders itself otherwise
 *   /sites/[id]/pos            legacy venue QR → redirects when the site has a code; else renders
 *   /s/[slug]                  the brand page (the standard branded page mounts the same
 *                              BookingSurface funnel as /sites/[id]; it is client-rendered)
 *
 * Seed facts: `Site.code` (`S-` + 6 Crockford symbols, unique) keys `/q/[site]`; the unit route
 * needs a `SunbedGroup` with `parcel`/`row_idx`/`seq` (UNIQUE per site) holding non-`pool` seats.
 * A POS booking has no email step, so there is no confirmation email to count.
 *
 * Also seen, not asserted: the seat page's header reads "Chiringuito La Cepa Playa" for EVERY
 * venue (hard-coded, apps/user/app/sites/[id]/pos/[itemId]/Reservation.tsx:336), and its view
 * calls a server action during render (`findAnonReservation`,
 * apps/user/app/sites/[id]/pos/[itemId]/view.tsx:32 — React logs "Cannot update a component
 * while rendering a different component").
 */

const PRICE = 10
const FEE = 0.49

async function seedQrSite(opts: { code: boolean; unit: boolean }) {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: FEE, code: opts.code })
  const seats = await seedSeats(site, 1, { unit: opts.unit })
  return { site, seats }
}

async function settle(siteId: string, paid: { id: string; ref: string }, seatIds: string[], anonId: string) {
  const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id: paid.id } })
  expect(reservation.anonId, 'owned by the anonymous guest').toBe(anonId)
  await assertSettled({
    kind: 'reservation',
    id: paid.id,
    paid: { venueAmount: PRICE, fee: FEE, paymentRef: paid.ref },
    guestEmail: null,
    seatIds,
  })
  await assertNoOrphans(siteId)
}

test('seat QR /q/[site]/[unit] books and pays the unit @critical', async ({ page, context }) => {
  // PRODUCT GAP (track 036 P0, 2026-12-05) — the canonical seat QR cannot book at all.
  // RESERVE sends `siteId: items[0]!.site?.id!`
  // (apps/user/app/sites/[id]/pos/[itemId]/Reservation.tsx:88), but this route passes the unit's
  // seats from `resolveQrTarget`, which loads them WITHOUT the `site` relation
  // (apps/user/app/q/resolve.ts:46; the legacy loader `loadPosUnitByItem` includes it). So
  // `saveReservationForMultipleItems` gets no siteId and returns `Invalid site ID`
  // (apps/user/app/sites/[id]/actions.ts:43); the page swallows the error and stays on RESERVE
  // (state `saving`), no reservation is created. Every printed card of a site WITH a code is
  // affected, because the legacy seat URL redirects here.
  // Observed: no Reservation row after RESERVE. Expected: a paid booking, as on the legacy route.
  test.fail()
  const { site, seats } = await seedQrSite({ code: true, unit: true })
  const anonId = await withAnonId(context)

  await page.goto(`/q/${site.code}/1-1-1`)
  await expectSeatPageReady(page)
  await page.getByRole('button', { name: 'RESERVE', exact: true }).click()
  const paid = await payDemoAtPos(page, site, PRICE)
  await settle(site.id, paid, seats.map((s) => s.id), anonId)
})

test('seat QR accepts a lowercase code and the four-segment seat id', async ({ page }) => {
  const { site } = await seedQrSite({ code: true, unit: true })
  await page.goto(`/q/${site.code!.toLowerCase()}/1-1-1-1`)
  await expectSeatPageReady(page)
})

test('venue QR /q/[site] books and pays a bed picked on the map', async ({ page, context }) => {
  const { site, seats } = await seedQrSite({ code: true, unit: false })
  const anonId = await withAnonId(context)

  await page.goto(`/q/${site.code}`)
  await pickBedOnVenueMap(page, seats[0]!.number)
  await page.getByRole('button', { name: 'PAY', exact: true }).click()
  const paid = await payDemoAtPos(page, site, PRICE)
  await settle(site.id, paid, seats.map((s) => s.id), anonId)
})

test('legacy /sites/[id]/pos/[itemId] redirects to the canonical seat QR, query preserved', async ({ page }) => {
  // Booking THROUGH the canonical seat page is the expected-fail test above (same page).
  const { site, seats } = await seedQrSite({ code: true, unit: true })

  await page.goto(`/sites/${site.id}/pos/${seats[0]!.id}?src=card`)
  await expect(page).toHaveURL(new RegExp(`/q/${site.code}/1-1-1\\?src=card$`))
  await expectSeatPageReady(page)
})

test('legacy /sites/[id]/pos/[itemId] still renders and completes when the site has no code', async ({
  page,
  context,
}) => {
  const { site, seats } = await seedQrSite({ code: false, unit: true })
  const anonId = await withAnonId(context)

  await page.goto(`/sites/${site.id}/pos/${seats[0]!.id}`)
  await expectSeatPageReady(page)
  expect(page.url(), 'no redirect without a site code').toContain(`/sites/${site.id}/pos/${seats[0]!.id}`)
  await page.getByRole('button', { name: 'RESERVE', exact: true }).click()
  const paid = await payDemoAtPos(page, site, PRICE)
  await settle(site.id, paid, seats.map((s) => s.id), anonId)
})

test('legacy /sites/[id]/pos redirects to the canonical venue QR and completes', async ({ page, context }) => {
  const { site, seats } = await seedQrSite({ code: true, unit: false })
  const anonId = await withAnonId(context)

  await page.goto(`/sites/${site.id}/pos?src=card`)
  await expect(page).toHaveURL(new RegExp(`/q/${site.code}\\?src=card$`))
  await pickBedOnVenueMap(page, seats[0]!.number)
  await page.getByRole('button', { name: 'PAY', exact: true }).click()
  const paid = await payDemoAtPos(page, site, PRICE)
  await settle(site.id, paid, seats.map((s) => s.id), anonId)
})

test('legacy /sites/[id]/pos still renders and completes when the site has no code', async ({ page, context }) => {
  const { site, seats } = await seedQrSite({ code: false, unit: false })
  const anonId = await withAnonId(context)

  await page.goto(`/sites/${site.id}/pos`)
  await pickBedOnVenueMap(page, seats[0]!.number)
  expect(page.url(), 'no redirect without a site code').toContain(`/sites/${site.id}/pos`)
  await page.getByRole('button', { name: 'PAY', exact: true }).click()
  const paid = await payDemoAtPos(page, site, PRICE)
  await settle(site.id, paid, seats.map((s) => s.id), anonId)
})

test('brand page /s/[slug] mounts the booking funnel and completes a paid booking', async ({ page, context }) => {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: FEE, slug: true })
  const seats = await seedSeats(site, 1)
  const anonId = await withAnonId(context)
  const email = guestEmail('brand')
  const total = PRICE + FEE

  // The brand page is client-rendered: wait for the funnel, not for the server HTML.
  await openSite(page, site, 1, `/s/${site.slug}`)
  const form = await continueToConfirm(page)
  await expect(form.getByText(`Sunbnb service fee${euro(FEE)}`)).toBeVisible()
  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: `Reserve · ${euro(total)}` }).click()

  const payNow = page.getByRole('button', { name: 'Pay now' }).filter({ visible: true })
  await expect(payNow).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(`Total: ${total.toFixed(2)} €`).filter({ visible: true })).toBeVisible()
  const reservation = await reservationOfSite(site.id)
  const ref = await paymentRefOf(reservation.id)
  await page.waitForTimeout(1_000)
  await payNow.click()
  await expect(page).toHaveURL(new RegExp(`/reservations/${reservation.id}`), { timeout: 45_000 })
  await expect(page.getByText('PAID ONLINE')).toBeVisible()

  expect(reservation.anonId).toBe(anonId)
  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: PRICE, fee: FEE, paymentRef: ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
})

test('the POS pay step shows the Sunbnb fee and the guest total before payment', async ({ page, context }) => {
  // PRODUCT GAP (track 036 P0, 2026-12-05) — both POS pages pass their own `preview` to
  // `PaymentView` (apps/user/app/sites/[id]/pos/Reservation.tsx:145 and
  // apps/user/app/sites/[id]/pos/[itemId]/Reservation.tsx:300), which REPLACES the
  // `ReservationItem` block that carries the Subtotal / Sunbnb service fee / Total breakdown
  // (apps/user/app/payment/CheckoutForm.tsx:29, apps/user/app/payment/ReservationItem.tsx:38).
  // The preview shows the venue price only ("10 €").
  // Observed: the guest is charged €10.49 but sees "10 €" and no fee line before paying.
  // Expected (track 035, EU drip-pricing rule): venue price + fee = total shown before the pay step.
  test.fail()
  const { site, seats } = await seedQrSite({ code: true, unit: false })
  await withAnonId(context)

  await page.goto(`/q/${site.code}`)
  await pickBedOnVenueMap(page, seats[0]!.number)
  await page.getByRole('button', { name: 'PAY', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Pay now' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Sunbnb service fee/)).toBeVisible({ timeout: 5_000 })
  await expect(page.getByText(new RegExp(`${(PRICE + FEE).toFixed(2)}`))).toBeVisible({ timeout: 5_000 })
})
