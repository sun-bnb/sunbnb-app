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
