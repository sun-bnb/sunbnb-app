import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { prisma } from './prisma'
import type { SiteHandle } from './seed'

// Drivers for the consumer sunbed booking funnel (`BookingSurface` on /sites/[id], desktop
// sidebar at the suite's 1100px viewport). Selectors live here so a funnel change is one edit.
//
// The funnel: the page opens with today + a free unit preselected → footer "Reserve" →
// (anonymous) the confirm step: summary with the price breakdown + email → "Reserve · €total" →
// unpaid site: straight to /reservations/<id>; paid site: the in-sheet payment step.

export const euro = (amount: number) => `€${amount.toFixed(2)}`

/** Open the site and wait until a seat is preselected and Reserve is live. */
export async function openSite(
  page: Page,
  site: SiteHandle,
  seatCount: number,
  path: string = `/sites/${site.id}`,
): Promise<void> {
  await page.goto(path)
  const selected = seatCount === 1 ? '1 sunbed' : `${seatCount} sunbeds`
  await expect(page.getByText(selected, { exact: true }).filter({ visible: true })).toBeVisible({ timeout: 45_000 })
  await expect(reserveButton(page)).toBeEnabled()
}

/** The footer Reserve button (exactly "Reserve"; the confirm step's reads "Reserve · €…"). */
export function reserveButton(page: Page) {
  // The funnel is mounted twice (desktop sidebar + the phone sheet); only one is visible.
  return page.getByRole('button', { name: 'Reserve', exact: true }).filter({ visible: true })
}

/** The anonymous confirm step (email + summary). */
export function confirmStep(page: Page) {
  return page.locator('form').filter({ has: page.locator('#guest-email') }).filter({ visible: true })
}

/** Footer Reserve → the confirm step is showing. */
export async function continueToConfirm(page: Page) {
  await reserveButton(page).click()
  const form = confirmStep(page)
  await expect(form.getByRole('heading', { name: 'Confirm your booking' })).toBeVisible()
  return form
}

/** The one reservation of a single-booking test site, once the funnel has created it. */
export async function reservationOfSite(siteId: string, timeout = 30_000) {
  let found: Awaited<ReturnType<typeof prisma.reservation.findFirst>> = null
  await expect
    .poll(
      async () => {
        found = await prisma.reservation.findFirst({ where: { siteId }, orderBy: { createdAt: 'desc' } })
        return found?.id ?? null
      },
      { message: `a reservation is created on site ${siteId}`, timeout },
    )
    .not.toBeNull()
  return found!
}

/** Wait until the reservation carries a payment ref (the demo step stamps it on mount). */
export async function paymentRefOf(reservationId: string, timeout = 30_000): Promise<string> {
  let ref: string | null = null
  await expect
    .poll(
      async () => {
        ref = (await prisma.reservation.findUnique({ where: { id: reservationId }, select: { paymentRef: true } }))
          ?.paymentRef ?? null
        return ref
      },
      { message: `reservation ${reservationId} gets a paymentRef`, timeout },
    )
    .not.toBeNull()
  return ref!
}

// ─── Live mode (track 036 P1): the hosted-checkout pay step ──────────────────

/**
 * Anonymous guest, paid site: open the site, Reserve → the confirm step (which must show the
 * venue price, the Sunbnb service fee and the total BEFORE paying) → fill the email →
 * "Reserve · €total". Leaves the browser on the pay step. The caller pins the anonId first
 * (`withAnonId`).
 */
export async function bookAnonymousPaid(
  page: Page,
  site: SiteHandle,
  seatCount: number,
  email: string,
): Promise<{ venueAmount: number; total: number }> {
  const venueAmount = site.price * seatCount
  const total = venueAmount + site.fee
  await openSite(page, site, seatCount)
  const form = await continueToConfirm(page)
  const row = (label: string) => form.locator('div').filter({ hasText: new RegExp(`^${label}€[0-9.]+$`) })
  await expect(row('Subtotal')).toHaveText(`Subtotal${euro(venueAmount)}`)
  await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${euro(site.fee)}`)
  await expect(row('Total')).toHaveText(`Total${euro(total)}`)
  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: `Reserve · ${euro(total)}` }).click()
  return { venueAmount, total }
}

/**
 * The pay-step order summary (`<section aria-label="Order summary">`), shared by every rail and
 * the demo path. Always asserts the price rows (`{n} sunbed(s) × {m} day(s)` / fee / Total — only
 * Total when the fee is 0). With `details` (the web sheet; a QR/POS `preview` replaces the detail
 * rows) it also asserts the venue heading, the Date row with its day count and the Sunbeds row.
 */
export async function expectPaySummary(
  page: Page,
  site: SiteHandle,
  opts: { venueAmount: number; fee: number; seats: number; days?: number; details?: boolean },
): Promise<void> {
  const days = opts.days ?? 1
  const amount = (n: number) => `${n.toFixed(2)} €`
  const summary = page.getByRole('region', { name: 'Order summary' }).filter({ visible: true })
  await expect(summary).toBeVisible()
  const row = (label: string | RegExp) =>
    summary.locator('dl > div').filter({ has: page.locator('dt', { hasText: typeof label === 'string' ? new RegExp(`^${label}$`) : label }) })
  const sunbeds = opts.seats === 1 ? '1 sunbed' : `${opts.seats} sunbeds`
  const dayText = days === 1 ? '1 day' : `${days} days`
  if (opts.details) {
    await expect(summary.getByRole('heading', { name: site.name })).toBeVisible()
    await expect(row('Date')).toContainText(dayText)
    await expect(row('Date')).toContainText(/\w{3}, \d{1,2} \w{3} \d{4}/)
    await expect(row('Sunbeds')).toContainText(sunbeds)
  }
  const total = opts.venueAmount + opts.fee
  if (opts.fee > 0) {
    await expect(row(`${sunbeds} × ${dayText}`)).toHaveText(`${sunbeds} × ${dayText}${amount(opts.venueAmount)}`)
    await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${amount(opts.fee)}`)
  }
  await expect(row('Total')).toHaveText(`Total${amount(total)}`)
}

/** The checkout line under the summary: the hold notice (and, on redirect rails, the redirect note). */
export async function expectHoldLine(page: Page, redirect: boolean): Promise<void> {
  const shown = (text: string) => page.getByText(text).filter({ visible: true })
  await expect(shown('Your sunbeds are held for 15 minutes while you pay.')).toBeVisible()
  if (redirect) await expect(shown("Secure checkout — you'll be redirected to pay")).toBeVisible()
}

/**
 * The in-sheet pay step of a real rail (`MolliePayment`): repeats the breakdown, then "Pay now"
 * creates the provider checkout and sends the browser to the hosted page. Returns once the click
 * is made.
 */
export async function payNowHosted(
  page: Page,
  site: SiteHandle,
  venueAmount: number,
  fee: number,
): Promise<void> {
  const seats = Math.round(venueAmount / site.price)
  const payNow = page.getByRole('button', { name: 'Pay now' }).filter({ visible: true })
  await expect(payNow).toBeVisible({ timeout: 30_000 })
  await expectPaySummary(page, site, { venueAmount, fee, seats, details: true })
  await expectHoldLine(page, true)
  await payNow.click()
}

/** The confirmation ticket `/reservations/<id>`: the venue, "PAID ONLINE", what the guest paid. */
export async function expectPaidTicket(
  page: Page,
  site: SiteHandle,
  reservationId: string,
  venueAmount: number,
): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/reservations/${reservationId}`), { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: site.name })).toBeVisible()
  await expect(page.getByText('PAID ONLINE')).toBeVisible()
  await expect(page.getByText(euro(venueAmount + site.fee), { exact: true })).toBeVisible()
  await expect(page.getByText(`incl. ${euro(site.fee)} Sunbnb service fee`)).toBeVisible()
}
