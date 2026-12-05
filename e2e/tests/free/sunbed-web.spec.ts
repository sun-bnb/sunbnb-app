import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { seedSeats, seedSite } from '../../support/seed'
import { confirmStep, continueToConfirm, openSite, reservationOfSite } from '../../support/booking'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * free / sunbed-web — the consumer reserve-first ONE-DAY booking on a pay-at-the-venue site
 * (track 014's headline flow: open site → today + a free seat preselected → Reserve → email →
 * booked). No payment leg: the booking is COMPLETE at creation and emails its confirmation.
 *
 * Born from a live regression (2026-08-15): track 017 P3 anchored the `to` civil date to venue
 * MIDNIGHT under an exclusive-checkout assumption, while every client sends the INCLUSIVE last
 * day — the default flow sends the SAME civil date twice, so `from >= to` rejected every one-day
 * booking with "End date must be after start date".
 */
test('one-day booking on a pay-at-the-venue site completes @critical', async ({ page, context, pageErrors }) => {
  const site = await seedSite({ provider: 'demo', paid: false })
  const [seat] = await seedSeats(site, 1)
  const anonId = await withAnonId(context)
  const email = guestEmail('free')

  await openSite(page, site, 1)
  const form = await continueToConfirm(page)

  // Nothing is charged online, so no price and no Sunbnb fee is shown.
  await expect(form.getByText('Sunbnb service fee')).toHaveCount(0)
  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: 'Reserve', exact: true }).click()

  // Unpaid site → straight to the reservation page.
  await expect(page).toHaveURL(/\/reservations\/c[a-z0-9]{24}/, { timeout: 30_000 })
  await expect(page.getByText('End date must be after start date')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: site.name })).toBeVisible()
  await expect(confirmStep(page)).toHaveCount(0)

  const reservation = await reservationOfSite(site.id)
  expect(page.url()).toContain(reservation.id)
  expect(reservation.anonId, 'owned by the anonymous guest').toBe(anonId)
  expect(reservation.guestEmail).toBe(email)
  // Exactly ONE venue civil day, inclusive: [start of day, end of the same day].
  const hours = (reservation.to.getTime() - reservation.from.getTime()) / 3_600_000
  expect(hours, 'spans one venue day').toBeGreaterThan(23)
  expect(hours, 'spans one venue day').toBeLessThanOrEqual(25)

  await assertSettled({ kind: 'reservation', id: reservation.id, paid: null, guestEmail: email, seatIds: [seat!.id] })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
