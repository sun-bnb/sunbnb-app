import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { assertSettled } from '../../support/invariants'

/**
 * demo / table-deposit — a restaurant table booked from /sites/[id]/table with a refundable
 * deposit, paid in demo mode → the deposit is HELD and the booking confirmed.
 *
 * A deposit is not a sale: NO Sunbnb guest fee (`TableReservation` has no fee column) and NO
 * invoice (one is written only if the venue later charges a no-show). One
 * "Reservation confirmed at <restaurant>" email, sent after the deposit (not on the pending row).
 *
 * Seed facts: `Site.restaurantId` → the restaurant (the page reads only that); the `restaurants`
 * feature flag (ON by default in development); `RestaurantHours` (or shifts) so slots exist;
 * an `active`, `onlineBookable` table with enough capacity; a deposit needs
 * `Restaurant.noShowPolicy = 'deposit'` AND `Table.requiresDeposit` (with hours only — a shift can
 * carry it instead), amount = `Table.depositPerGuest ?? Restaurant.depositPerGuest` × party size.
 */

const PER_GUEST = 5
const PARTY = 2

test('guest books a table with a deposit: held, confirmed, no fee and no invoice @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const site = await seedSite({ provider: 'demo', paid: false, label: 'Table' })
  const restaurant = await seedRestaurant({
    partner: PARTNERS.demo,
    site,
    noShowPolicy: 'deposit',
    tables: [{ capacity: 4, requiresDeposit: true, depositPerGuest: PER_GUEST }],
    alwaysOpen: true,
  })
  const anonId = await withAnonId(context)
  const email = guestEmail('table')
  const deposit = PER_GUEST * PARTY
  // Tomorrow in the venue's zone: every slot of the day is still in the future.
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
    new Date(Date.now() + 24 * 60 * 60 * 1000),
  )

  await page.goto(`/sites/${site.id}/table?date=${date}&partySize=${PARTY}`)
  await expect(page.getByRole('heading', { name: `Book a table at ${restaurant.name}` })).toBeVisible({
    timeout: 45_000,
  })
  await expect(page.getByRole('heading', { name: 'Available times' })).toBeVisible()
  const slot = page.getByRole('button', { name: /^12:00/ })
  await expect(slot).toBeVisible({ timeout: 30_000 })
  await hydrated(slot)
  await slot.click()

  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible()
  await page.getByRole('textbox', { name: /^Name/ }).fill('E2E Guest')
  await page.getByRole('textbox', { name: /^Email/ }).fill(email)
  await page.getByRole('button', { name: 'Confirm reservation', exact: true }).click()

  // The deposit step: the amount is shown before paying, and there is no Sunbnb fee on it.
  await expect(page.getByText('A refundable deposit is required to confirm your table.')).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByText(`€${deposit.toFixed(2)}`)).toBeVisible()
  await expect(page.getByText(/Sunbnb service fee/)).toHaveCount(0)

  const pending = await prisma.tableReservation.findFirstOrThrow({ where: { restaurantId: restaurant.id } })
  expect(pending.status).toBe('pending_payment')
  expect(pending.depositStatus).toBe('pending')
  expect(pending.anonId).toBe(anonId)

  await page.getByRole('button', { name: 'Pay deposit (demo)' }).click()
  await expect(page).toHaveURL(new RegExp(`/table-reservations/${pending.id}`), { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: 'Reservation confirmed' })).toBeVisible()

  const held = await prisma.tableReservation.findUniqueOrThrow({ where: { id: pending.id } })
  expect(held.paymentRef).toMatch(/^pi_demo_/)
  expect(held.tableId).toBe(restaurant.tables[0]!.id)
  expect(held.partySize).toBe(PARTY)

  await assertSettled({
    kind: 'table-deposit',
    id: pending.id,
    depositAmount: deposit,
    guestEmail: email,
    restaurantName: restaurant.name,
  })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
