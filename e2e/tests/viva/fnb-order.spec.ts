import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedProducts, seedReservation, seedSeats, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { euro } from '../../support/booking'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubFail, stubPay } from '../../support/providers/viva'
import { assertSettled } from '../../support/invariants'

/**
 * viva / fnb-order — F&B ordered from a reservation (/reservations/[id]) and paid on the Viva
 * rail: `POST /api/payment/create { kind: 'order' }` → the hosted page → the return route, which
 * confirms and sends the guest back to `/reservations/<id>?orderId=…`.
 *
 * The order is its own payment: the provider charges the venue total + the F&B service fee.
 * Settled: `Order.status = complete`, `vso_` ref, the fee snapshot, PARTNER + GUEST invoices.
 * No email is sent for an F&B order. Seed facts as in demo/fnb-order.spec.ts, plus: the site's
 * `paymentProvider = 'viva'` and a fee > 0 (the Viva adapter refuses a zero ISV fee on a sale).
 */

const FEE = 0.35

async function orderToCheckout(page: import('@playwright/test').Page, context: import('@playwright/test').BrowserContext) {
  const site = await seedSite({
    provider: 'viva',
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
  await expect(page.getByText('Demo mode — no card is charged')).toHaveCount(0)

  const pay = page.getByRole('button', { name: `Pay ${euro(guestTotal)}` })
  await expect(pay).toBeEnabled({ timeout: 30_000 })
  await pay.click()
  const checkout = await onStubCheckout(page)

  const orders = await prisma.order.findMany({ where: { siteId: site.id }, include: { orderItems: true } })
  expect(orders.length, 'exactly one order was created').toBe(1)
  const order = orders[0]!
  expect(order.status, 'the order waits for the provider').toBe('processing')
  expect(order.paymentRef).toBe(checkout.paymentRef)
  expect(order.reservationId).toBe(reservation.id)
  expect(order.anonId).toBe(anonId)
  expect(order.userId, 'an anonymous order is filed under the site owner').toBe(PARTNERS.viva.userId)
  return { site, reservation, order, checkout, venueTotal, guestTotal }
}

test('guest orders food and pays venue total + fee on the Viva page @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const { reservation, order, checkout, venueTotal, guestTotal } = await orderToCheckout(page, context)
  expect(checkout.amount, 'the provider charges venue total + fee').toBe(guestTotal)

  await stubPay(page)
  await expect(page).toHaveURL(new RegExp(`/reservations/${reservation.id}\\?.*orderId=${order.id}`), {
    timeout: 45_000,
  })
  await expect(page.getByRole('status').filter({ hasText: 'Order received' })).toBeVisible({ timeout: 30_000 })

  const paid = { venueAmount: venueTotal, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount, refPrefix: 'vso_' }
  await assertSettled({ kind: 'order', id: order.id, paid })
  // A late duplicate webhook changes nothing.
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid, { times: 2 })).toEqual([200, 200])
  await assertSettled({ kind: 'order', id: order.id, paid })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('order payment declined at the provider: payment_failed, no invoice', async ({ page, context }) => {
  const { order, checkout } = await orderToCheckout(page, context)

  await stubFail(page, { returns: false })
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.failed)).toEqual([200])

  const failed = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { invoices: true } })
  expect(failed.status).toBe('payment_failed')
  expect(failed.invoices.length, 'no invoice for a failed order').toBe(0)
  expect(await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef } })).toBe(0)
})
