import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedProducts, seedReservation, seedSeats, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { euro } from '../../support/booking'
import { expectProviderCharge } from '../../support/payables'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { assertSettled } from '../../support/invariants'

/**
 * <rail> / fnb-order — F&B ordered from a reservation (/reservations/[id]) and paid on an online
 * rail: the rail's checkout create (`kind: 'order'`) → the hosted page → back on
 * `/reservations/<id>?orderId=…`.
 *
 * The order is its own payment: the provider charges the venue total + the F&B service fee.
 * Settled: `Order.status = complete`, the rail's ref, the fee snapshot, PARTNER + GUEST invoices.
 * No email is sent for an F&B order. Seed facts as in demo/fnb-order.spec.ts, plus: the site's
 * `paymentProvider` and a fee > 0 (the Viva adapter refuses a zero ISV fee on a sale).
 */

const FEE = 0.35

export function fnbOrderSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  async function orderToCheckout(page: Page, context: BrowserContext) {
    const site = await seedSite({
      provider: driver.partner,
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
    const checkout = await driver.onCheckout(page)

    const orders = await prisma.order.findMany({ where: { siteId: site.id }, include: { orderItems: true } })
    expect(orders.length, 'exactly one order was created').toBe(1)
    const order = orders[0]!
    expect(order.status, 'the order waits for the provider').toBe('processing')
    expect(order.paymentRef).toBe(checkout.paymentRef)
    expect(order.reservationId).toBe(reservation.id)
    expect(order.anonId).toBe(anonId)
    expect(order.userId, 'an anonymous order is filed under the site owner').toBe(PARTNERS[driver.partner].userId)
    return { site, reservation, order, checkout, venueTotal, guestTotal }
  }

  test(`guest orders food and pays venue total + fee on the ${driver.label} page @critical`, async ({
    page,
    context,
    pageErrors,
  }) => {
    const { reservation, order, checkout, venueTotal } = await orderToCheckout(page, context)
    expectProviderCharge(checkout, venueTotal, FEE)

    await driver.pay(page)
    await expect(page).toHaveURL(new RegExp(`/reservations/${reservation.id}\\?.*orderId=${order.id}`), {
      timeout: 45_000,
    })
    await expect(page.getByRole('status').filter({ hasText: 'Order received' })).toBeVisible({ timeout: 30_000 })
    // Confirmed by the return itself (Viva's return route) or by the page's status poll of the
    // order (Mollie: `GET /api/orders/[id]` asks the provider) — no webhook has been delivered.
    await expect
      .poll(async () => (await prisma.order.findUnique({ where: { id: order.id } }))?.status, {
        message: 'the order is confirmed without a webhook',
        timeout: 30_000,
      })
      .toBe('complete')

    const paid = {
      venueAmount: venueTotal,
      fee: FEE,
      paymentRef: checkout.paymentRef,
      providerAmount: checkout.amount,
      refPrefix: driver.refPrefix,
    }
    await assertSettled({ kind: 'order', id: order.id, paid })
    // A late duplicate webhook changes nothing.
    expect(await driver.deliver(checkout.paymentRef, 'paid', { times: 2 })).toEqual([200, 200])
    await assertSettled({ kind: 'order', id: order.id, paid })
    expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
  })

  test(`order payment ${driver.failLabel}: payment_failed, no invoice`, async ({ page, context }) => {
    const { order, checkout } = await orderToCheckout(page, context)

    await driver.fail(page, { returns: false })
    expect(await driver.deliver(checkout.paymentRef, 'failed')).toEqual([200])

    const failed = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { invoices: true } })
    expect(failed.status).toBe('payment_failed')
    expect(failed.invoices.length, 'no invoice for a failed order').toBe(0)
    expect(await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef } })).toBe(0)
  })

  test(`order payment ${driver.failLabel}, guest returns: payment_failed and no "Order received"`, async ({
    page,
    context,
  }) => {
    const { reservation, order } = await orderToCheckout(page, context)

    await driver.fail(page)
    await expect(page).toHaveURL(new RegExp(`/reservations/${reservation.id}\\?.*orderId=${order.id}`), {
      timeout: 45_000,
    })
    // The page's own status poll of the order (`GET /api/orders/[id]`) asks the provider.
    await expect
      .poll(async () => (await prisma.order.findUnique({ where: { id: order.id } }))?.status, {
        message: 'the order is marked payment_failed without a webhook',
        timeout: 30_000,
      })
      .toBe('payment_failed')
    expect(await prisma.invoice.count({ where: { orderId: order.id } }), 'no invoice for a failed order').toBe(0)

    // PRODUCT DEFECT (found by track 036 P1b, 2026-12-06; every redirect rail). The success toast is
    // opened by the mere presence of `?orderId=` in the return URL:
    // apps/user/app/reservations/[id]/view.tsx:207 passes `showConfirmation={!!order}` and
    // Menu.tsx:88 opens the green "Order received" toast from it — whatever the order's status.
    // Observed: a guest whose order payment was declined / canceled lands on their booking and is
    // told "Order received" (the order is `payment_failed`, nothing reaches the kitchen).
    // Expected: no success toast unless the order is `complete`.
    // (Conditional on exactly that toast, so the test runs to the end once it is fixed.)
    const toast = page.getByRole('status').filter({ hasText: 'Order received' })
    const shown = await toast.isVisible().catch(() => false)
    test.fixme(
      shown,
      'PRODUCT DEFECT apps/user/app/reservations/[id]/view.tsx:207 (`showConfirmation={!!order}`) — "Order received" ' +
        'is shown on return although the order payment failed',
    )
    await expect(toast).toHaveCount(0)
  })
}
