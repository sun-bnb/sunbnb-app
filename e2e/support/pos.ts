import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { paymentRefOf, reservationOfSite, euro } from './booking'
import type { SiteHandle } from './seed'

// Drivers for the QR / POS entry pages of the user app. They are NOT the BookingSurface funnel:
//   - seat QR  `/q/[site]/[unit]` (= legacy `/sites/[id]/pos/[itemId]`): the unit drawn as art,
//     a RESERVE button, then the in-page payment panel (`PaymentView` with a `preview`).
//   - venue QR `/q/[site]` (= legacy `/sites/[id]/pos`): the Google map of beds
//     (`SunbedSelection`), tap a bed → a PAY button → the same payment panel.
// There is no email step: an anonymous POS booking has no guest address, so no confirmation
// email can be sent.

/**
 * Wait until React has hydrated an element. These pages are server-rendered, so a button is
 * visible (and Playwright-clickable) before its onClick exists; a click in that window is lost.
 * React stamps `__reactProps$…` on a DOM node when it hydrates it.
 */
export async function hydrated(locator: Locator, timeout = 45_000): Promise<void> {
  await expect
    .poll(() => locator.evaluate((el) => Object.keys(el).some((k) => k.startsWith('__reactProps'))), {
      message: 'the element is hydrated',
      timeout,
    })
    .toBe(true)
}

/** Seat QR page: the unit reads "Available" and RESERVE is live (hydrated). */
export async function expectSeatPageReady(page: Page): Promise<void> {
  await expect(page.getByText('Available', { exact: true })).toBeVisible({ timeout: 45_000 })
  const reserve = page.getByRole('button', { name: 'RESERVE', exact: true })
  await expect(reserve).toBeEnabled()
  await hydrated(reserve)
}

/** Venue QR page: wait for the map's bed markers, tap the bed, PAY appears. */
export async function pickBedOnVenueMap(page: Page, seatNumber: number): Promise<void> {
  const marker = page.getByRole('button', { name: new RegExp(`^Sunbed ${seatNumber}, (free|selected)$`) })
  await expect(marker, 'the bed marker is on the map (Google Maps loaded)').toBeVisible({ timeout: 60_000 })
  const free = page.getByRole('button', { name: `Sunbed ${seatNumber}, free` })
  const pay = page.getByRole('button', { name: 'PAY', exact: true })
  // The map may preselect a free bed on open, and markers re-mount shortly after the map
  // settles (a first tap can land on a stale node) — so tap only while the bed still reads
  // "free", until PAY is there. Tapping is idempotent: `free` stops matching once selected.
  await expect(async () => {
    if (!(await pay.isVisible()) && (await free.isVisible())) await free.click({ timeout: 3_000 })
    await expect(pay).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
  await hydrated(pay)
}

/**
 * The POS payment panel in demo mode → the confirmation ticket.
 *
 * The demo step stamps the `pi_demo_` ref (and CONFIRMS the booking) when it mounts; Pay now
 * only carries the ref to the return page. On the SEAT page there is a second way out: the page
 * looks up the guest's active booking for the seat on every render (`findAnonReservation`) and
 * forwards to its ticket, which in demo mode can happen before Pay now is clicked. Either way
 * the guest must land on `/reservations/<id>` showing what they paid.
 */
export async function payDemoAtPos(
  page: Page,
  site: SiteHandle,
  venueAmount: number,
): Promise<{ id: string; ref: string }> {
  const reservation = await reservationOfSite(site.id, 20_000)
  const ref = await paymentRefOf(reservation.id)
  expect(ref).toMatch(/^pi_demo_/)
  await page.waitForTimeout(1_000) // let the step re-render with the ref before the click reads it
  const ticket = new RegExp(`/reservations/${reservation.id}`)
  if (!ticket.test(page.url())) {
    await page
      .getByRole('button', { name: 'Pay now' })
      .click({ timeout: 10_000 })
      .catch(() => undefined) // already forwarded to the ticket
  }

  const total = venueAmount + site.fee
  await expect(page).toHaveURL(ticket, { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: site.name })).toBeVisible()
  await expect(page.getByText('PAID ONLINE')).toBeVisible()
  await expect(page.getByText(euro(total), { exact: true })).toBeVisible()
  await expect(page.getByText(`incl. ${euro(site.fee)} Sunbnb service fee`)).toBeVisible()
  return { id: reservation.id, ref }
}
