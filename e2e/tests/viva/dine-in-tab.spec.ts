import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { placeRound } from '../../support/dine'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubPay } from '../../support/providers/viva'
import { assertSettled } from '../../support/invariants'

/**
 * viva / dine-in-tab — the table QR `/tables/[tableId]`: two rounds on one tab, "Close & pay" →
 * `POST /api/payment/create { kind: 'tab' }` (the tab is CLAIMED: `pending_payment`) → the Viva
 * hosted page → the return route → `/tables/<tableId>?tabReturn=<tabId>` → receipt.
 *
 * One payment → the F&B fee once; the provider charges venue total + fee. Settled: tab `paid`,
 * `open_table_id` NULLed, `vso_` ref, the fee snapshot, PARTNER + GUEST invoices
 * (`product = 'restaurant'`). The restaurant is LINKED to a site, so the rail and the fee resolve
 * through the site (`Site.paymentProvider = 'viva'`, a site-level F&B fee > 0).
 */

const FEE = 0.35
const VENUE_TOTAL = 16 + 6.5
const GUEST_TOTAL = VENUE_TOTAL + FEE
const money = (n: number) => `${n.toFixed(2)} €`

/** Two rounds, Close & pay, the Viva page, Pay, back on the table page showing "Payment received". */
async function payTabOnViva(page: Page, context: BrowserContext) {
  const site = await seedSite({ provider: 'viva', paid: false, fees: { 'food-and-beverage': FEE } })
  const restaurant = await seedRestaurant({
    partner: PARTNERS.viva,
    site,
    dineIn: true,
    tables: [{ capacity: 4 }],
    menu: [
      { name: 'E2E Paella', gross: 16 },
      { name: 'E2E Sangria', gross: 6.5 },
    ],
  })
  const table = restaurant.tables[0]!
  await withAnonId(context)

  await page.goto(`/tables/${table.id}`)
  await placeRound(page, 'E2E Paella')
  await placeRound(page, 'E2E Sangria')
  await expect(page.getByText('Round 2', { exact: true })).toBeVisible()
  const tab = await prisma.tableTab.findFirstOrThrow({ where: { tableId: table.id } })

  // BEFORE paying: subtotal, the Sunbnb fee as its own line, and the total.
  await page.getByRole('button', { name: /close & pay/i }).click()
  const confirm = page.getByRole('dialog', { name: 'Confirm payment' })
  await expect(confirm).toBeVisible()
  await expect(confirm.getByText(money(VENUE_TOTAL))).toBeVisible()
  await expect(confirm.getByText('Sunbnb service fee')).toBeVisible()
  await expect(confirm.getByText(money(FEE))).toBeVisible()
  await expect(confirm.getByText(money(GUEST_TOTAL))).toBeVisible()
  await confirm.getByRole('button', { name: 'Pay now', exact: true }).click()

  const checkout = await onStubCheckout(page)
  expect(checkout.amount, 'the provider charges venue total + fee').toBe(GUEST_TOTAL)
  const claimed = await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })
  expect(claimed.status, 'the tab is claimed while the guest pays').toBe('pending_payment')
  expect(claimed.paymentRef).toBe(checkout.paymentRef)

  await stubPay(page)
  await expect(page).toHaveURL(new RegExp(`/tables/${table.id}`), { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: 'Payment received — your tab is closed' })).toBeVisible({
    timeout: 45_000,
  })
  return { site, table, tab, checkout }
}

test('guest runs a two-round tab and pays venue total + fee on the Viva page @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const { site, tab, checkout } = await payTabOnViva(page, context)

  // The receipt (opened by URL — the paid screen's link is the expected failure below).
  await page.goto(`/tabs/${tab.id}/receipt`)
  await expect(page.getByText(site.name)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('cell', { name: 'E2E Paella x (1)' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'E2E Sangria x (1)' })).toBeVisible()
  await expect(page.getByRole('row', { name: /Sunbnb service fee/ })).toContainText('0.35 €')
  await expect(page.locator('body')).toContainText(new RegExp(`Total Paid\\s*${GUEST_TOTAL.toFixed(2)} €`))

  const orders = await prisma.order.findMany({ where: { tabId: tab.id } })
  for (const o of orders) expect(o.paymentRef, 'each round is stamped with the tab ref').toBe(checkout.paymentRef)
  const paid = {
    venueAmount: VENUE_TOTAL,
    fee: FEE,
    paymentRef: checkout.paymentRef,
    providerAmount: checkout.amount,
    refPrefix: 'vso_',
  }
  await assertSettled({ kind: 'tab', id: tab.id, rounds: 2, paid })
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  await assertSettled({ kind: 'tab', id: tab.id, rounds: 2, paid })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('back from the hosted page, the paid screen shows the total and links to the receipt', async ({
  page,
  context,
}) => {
  // EXPECTED FAILURE — product gap on every REDIRECT rail (Mollie / Stripe / Viva), no track gap id.
  // apps/user/app/tables/[tableId]/view.tsx keeps the paid total and the tab id in React state
  // set before the redirect (`handlePayClick`, :445-446). The hosted page is a full navigation, so
  // on return both are gone: the `tabReturn` poll sets `{ phase: 'paid', paidTotal: prePaidTotal }`
  // with `prePaidTotal` undefined (:373) and never sets `paidTabId` although it holds the id
  // (`tabReturnId`), so the link at :549 is not rendered. Observed: "Payment received — your tab is
  // closed" with no amount and no "View receipt" link (the demo rail, which never leaves the page,
  // shows both). Expected: the amount paid and the receipt link.
  // (The marker is conditional on the paid screen being up WITHOUT the link.)
  const { tab } = await payTabOnViva(page, context)
  await page.waitForTimeout(1_000)
  test.fail(
    (await page.getByRole('link', { name: 'View receipt' }).count()) === 0,
    'the paid screen loses the tab id and the total across the redirect',
  )
  await expect(page.getByText(money(GUEST_TOTAL))).toBeVisible({ timeout: 5_000 })
  await expect(page.getByRole('link', { name: 'View receipt' })).toHaveAttribute('href', `/tabs/${tab.id}/receipt`, {
    timeout: 5_000,
  })
})
