import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { signInGuest, withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite, type SeatHandle, type SiteHandle } from '../../support/seed'
import {
  continueToConfirm,
  euro,
  openSite,
  paymentRefOf,
  reservationOfSite,
  reserveButton,
} from '../../support/booking'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * demo / sunbed-web — a PAID site in demo mode, booked from /sites/[id].
 *
 * The guest-paid fee model (track 035): the guest pays the venue's price + the Sunbnb service
 * fee (fixed, ONCE per payment), must see both and the total BEFORE the pay step (EU drip-pricing
 * ban), and afterwards sees what they paid. Settled state: `paymentAmount` = venue amount,
 * `guestServiceFee` = the fee snapshot, one PARTNER invoice (venue amount) + one B2C PLATFORM
 * invoice to the guest (the fee), the seats held, one confirmation email.
 */

const PRICE = 10
const FEE = 0.49

/** The in-sheet demo payment step → Pay now → the confirmation ticket. Returns the paid ref. */
async function payDemo(page: Page, site: SiteHandle, venueAmount: number): Promise<{ id: string; ref: string }> {
  const total = venueAmount + site.fee

  // The pay step repeats the breakdown: venue price + fee = total. (The funnel is mounted twice —
  // desktop sidebar + the hidden phone sheet — so every locator takes the visible one.)
  const shown = (text: string) => page.getByText(text).filter({ visible: true })
  const payNow = page.getByRole('button', { name: 'Pay now' }).filter({ visible: true })
  await expect(payNow).toBeVisible({ timeout: 30_000 })
  await expect(shown(`Subtotal: ${venueAmount.toFixed(2)} €`)).toBeVisible()
  await expect(shown(`Sunbnb service fee: ${site.fee.toFixed(2)} €`)).toBeVisible()
  await expect(shown(`Total: ${total.toFixed(2)} €`)).toBeVisible()

  // The demo step stamps the `pi_demo_` ref (and confirms) when it mounts; Pay now only carries
  // that ref to the return page, so wait for it before clicking.
  const reservation = await reservationOfSite(site.id)
  const ref = await paymentRefOf(reservation.id)
  expect(ref).toMatch(/^pi_demo_/)
  await page.waitForTimeout(1_000) // let the step re-render with the ref before the click reads it
  await payNow.click()

  // Return page → the confirmation ticket, which shows what the guest PAID (venue + fee).
  await expect(page).toHaveURL(new RegExp(`/reservations/${reservation.id}`), { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: site.name })).toBeVisible()
  await expect(page.getByText('PAID ONLINE')).toBeVisible()
  await expect(page.getByText(euro(total), { exact: true })).toBeVisible()
  await expect(page.getByText(`incl. ${euro(site.fee)} Sunbnb service fee`)).toBeVisible()

  return { id: reservation.id, ref }
}

/** Under the seat picker, before anything is submitted: "€10.00 + €0.49 service fee". */
const feeHint = (page: Page, venueAmount: number, fee: number) =>
  page.getByText(`${euro(venueAmount)} + ${euro(fee)} service fee`).filter({ visible: true })

async function seedPaid(seats: number, unit = false): Promise<{ site: SiteHandle; seats: SeatHandle[] }> {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: FEE })
  return { site, seats: await seedSeats(site, seats, { unit }) }
}

/** Anonymous guest: Reserve → confirm step (breakdown + email) → Reserve · €total. */
async function bookAnonymous(page: Page, context: BrowserContext, site: SiteHandle, seatCount: number, email: string) {
  const venueAmount = PRICE * seatCount
  const total = venueAmount + site.fee
  const anonId = await withAnonId(context)

  await openSite(page, site, seatCount)
  // Already under the seat picker: "€10.00 + €0.49 service fee".
  await expect(feeHint(page, venueAmount, site.fee)).toBeVisible()

  const form = await continueToConfirm(page)
  // BEFORE paying: venue price, the Sunbnb service fee as its own line, and the total.
  const row = (label: string) => form.locator('div').filter({ hasText: new RegExp(`^${label}€[0-9.]+$`) })
  await expect(row('Subtotal')).toHaveText(`Subtotal${euro(venueAmount)}`)
  await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${euro(site.fee)}`)
  await expect(row('Total')).toHaveText(`Total${euro(total)}`)

  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: `Reserve · ${euro(total)}` }).click()
  return { anonId, venueAmount }
}

test('anonymous guest books one sunbed for one day and pays venue price + fee @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const { site, seats } = await seedPaid(1)
  const email = guestEmail('demo')

  const { anonId, venueAmount } = await bookAnonymous(page, context, site, 1, email)
  const paid = await payDemo(page, site, venueAmount)

  const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id: paid.id } })
  expect(reservation.anonId).toBe(anonId)
  expect(reservation.paymentAmount).toBe(10)
  expect(reservation.guestServiceFee).toBe(0.49)

  await assertSettled({
    kind: 'reservation',
    id: paid.id,
    paid: { venueAmount: 10, fee: 0.49, paymentRef: paid.ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('two sunbeds in one payment carry the fee ONCE', async ({ page, context, pageErrors }) => {
  // One parasol unit of two beds: the page preselects the whole free unit.
  const { site, seats } = await seedPaid(2, true)
  const email = guestEmail('demo2')

  const { venueAmount } = await bookAnonymous(page, context, site, 2, email)
  expect(venueAmount).toBe(20)
  const paid = await payDemo(page, site, venueAmount)

  await assertSettled({
    kind: 'reservation',
    id: paid.id,
    paid: { venueAmount: 20, fee: 0.49, paymentRef: paid.ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('signed-in guest books in one tap and pays venue price + fee', async ({ page, context, pageErrors }) => {
  const { site, seats } = await seedPaid(1)
  const email = guestEmail('member')
  await signInGuest(context, email)

  await openSite(page, site, 1)
  await expect(feeHint(page, PRICE, FEE)).toBeVisible()
  // Signed in: no confirm step, Reserve goes straight to the pay step.
  await reserveButton(page).click()
  const paid = await payDemo(page, site, PRICE)

  const user = await prisma.user.findUniqueOrThrow({ where: { email } })
  const reservation = await prisma.reservation.findUniqueOrThrow({ where: { id: paid.id } })
  expect(reservation.userId, 'owned by the signed-in guest').toBe(user.id)
  expect(reservation.anonId).toBeNull()

  await assertSettled({
    kind: 'reservation',
    id: paid.id,
    paid: { venueAmount: 10, fee: 0.49, paymentRef: paid.ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
