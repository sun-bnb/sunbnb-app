import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedProducts, seedReservation, seedSeats, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { euro } from '../../support/booking'
import { assertSettled } from '../../support/invariants'

/**
 * demo / fnb-order — F&B ordered from a completed reservation (/reservations/[id]) and paid.
 *
 * The order is its OWN payment, so it carries its own Sunbnb service fee (fee once per payment),
 * shown before the pay step (Subtotal / Sunbnb service fee / Total). Settled: `Order.status =
 * complete`, `paymentAmount` = the venue's gross, `guestServiceFee` = the fee snapshot, a PARTNER
 * invoice (venue amount) + a B2C PLATFORM invoice to the guest (the fee), both by `orderId`.
 * No email is sent for an F&B order (`processConfirmedOrder` has no email call).
 *
 * Seed facts: `Site.appSalesEnabled`; `orderPaymentType ?? type` must be exactly `'paid'` (any
 * other value is the off-platform "Send order" path); a resolvable `food-and-beverage` service fee
 * (the "Food & Drinks" button is hidden without one); `Product` rows (net `price`, VAT RATE in
 * `tax`, gross `totalPrice`); the partner's plan must grant FOOD_AND_BEVERAGE (PRO does). The
 * reservation's own status / dates are not checked by the order flow — only its ownership.
 */

const FEE = 0.35

test('guest orders food from their reservation and pays venue total + fee @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  // The SUNBED side is pay-at-the-venue; F&B is paid online — `orderPaymentType` alone decides.
  const site = await seedSite({
    provider: 'demo',
    paid: false,
    appSales: true,
    orderPaymentType: 'paid',
    fees: { 'food-and-beverage': FEE },
  })
  const seats = await seedSeats(site, 1)
  const [burger, water] = await seedProducts(site, [
    { name: 'E2E Burger', gross: 11 },
    { name: 'E2E Water', gross: 2.5, category: 'drink' },
  ])
  const anonId = await withAnonId(context)
  const reservation = await seedReservation(site, seats, { anonId })
  const venueTotal = burger!.gross * 2 + water!.gross // 24.50
  const guestTotal = venueTotal + FEE

  await page.goto(`/reservations/${reservation.id}?anonId=${anonId}`)
  const openMenu = page.getByRole('button', { name: 'Food & Drinks' })
  await expect(openMenu).toBeVisible({ timeout: 45_000 })
  await hydrated(openMenu)
  await openMenu.click()

  // Product cards: the +/- buttons share one label, so scope by the card's name.
  const card = (name: string) =>
    page.locator('div.rounded-2xl').filter({ has: page.getByText(name, { exact: true }) })
  await expect(card(burger!.name)).toBeVisible()
  await card(burger!.name).getByRole('button', { name: 'Add one' }).click()
  await card(burger!.name).getByRole('button', { name: 'Add one' }).click()
  await card(water!.name).getByRole('button', { name: 'Add one' }).click()

  await page.getByRole('button', { name: /Checkout/ }).click()
  await expect(page.getByRole('heading', { name: 'Review your order' })).toBeVisible()
  await page.getByRole('button', { name: /Continue to payment/ }).click()

  // BEFORE paying: the venue subtotal, the Sunbnb fee as its own line, and the total.
  await expect(page.getByRole('heading', { name: 'Order payment' })).toBeVisible({ timeout: 30_000 })
  const row = (label: string) => page.locator('div.flex.justify-between').filter({ hasText: new RegExp(`^${label}€`) })
  await expect(row('Subtotal')).toHaveText(`Subtotal${euro(venueTotal)}`)
  await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${euro(FEE)}`)
  await expect(row('Total')).toHaveText(`Total${euro(guestTotal)}`)
  await expect(page.getByText('Demo mode — no card is charged')).toBeVisible()

  // The demo step confirms the order when it mounts; the button (enabled once that returned)
  // only navigates back to the reservation.
  const pay = page.getByRole('button', { name: `Pay ${euro(guestTotal)}` })
  await expect(pay).toBeEnabled({ timeout: 30_000 })
  await pay.click()
  await expect(page).toHaveURL(/orderId=c[a-z0-9]{24}/, { timeout: 30_000 })
  await expect(page.getByRole('status').filter({ hasText: 'Order received' })).toBeVisible()

  const orders = await prisma.order.findMany({ where: { siteId: site.id }, include: { orderItems: true } })
  expect(orders.length, 'exactly one order was created').toBe(1)
  const order = orders[0]!
  expect(page.url()).toContain(`orderId=${order.id}`)
  expect(order.reservationId).toBe(reservation.id)
  expect(order.anonId).toBe(anonId)
  expect(order.userId, 'an anonymous order is filed under the site owner').toBe(PARTNERS.demo.userId)
  expect(order.paymentRef).toMatch(/^pi_demo_/)
  expect(order.orderItems.map((i) => `${i.name}×${i.quantity}`).sort()).toEqual(['E2E Burger×2', 'E2E Water×1'])

  await assertSettled({ kind: 'order', id: order.id, paid: { venueAmount: venueTotal, fee: FEE } })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
