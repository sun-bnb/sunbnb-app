import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { placeRound } from '../../support/dine'
import { expectProviderCharge } from '../../support/payables'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { assertSettled } from '../../support/invariants'
import { webhook } from '../../support/remote'

/**
 * <rail> / dine-in-tab — the table QR `/tables/[tableId]`: two rounds on one tab, "Close & pay" →
 * the rail's checkout create (`kind: 'tab'`; the tab is CLAIMED: `pending_payment`) → the hosted
 * page → back on `/tables/<tableId>?tabReturn=<tabId>` → receipt.
 *
 * One payment → the F&B fee once; the provider charges venue total + fee. Settled: tab `paid`,
 * `open_table_id` NULLed, the rail's ref, the fee snapshot, PARTNER + GUEST invoices
 * (`product = 'restaurant'`). The restaurant is LINKED to a site, so the rail and the fee resolve
 * through the site (`Site.paymentProvider`, a site-level F&B fee > 0).
 */

const FEE = 0.35
const VENUE_TOTAL = 16 + 6.5
const GUEST_TOTAL = VENUE_TOTAL + FEE
const money = (n: number) => `${n.toFixed(2)} €`

export function dineInTabSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  /** Two rounds, Close & pay, the hosted page, Pay, back on the table page showing "Payment received". */
  async function payTab(page: Page, context: BrowserContext) {
    const site = await seedSite({ provider: driver.partner, paid: false, fees: { 'food-and-beverage': FEE } })
    const restaurant = await seedRestaurant({
      partner: PARTNERS[driver.partner],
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

    const checkout = await driver.onCheckout(page)
    expectProviderCharge(checkout, VENUE_TOTAL, FEE)
    const claimed = await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })
    expect(claimed.status, 'the tab is claimed while the guest pays').toBe('pending_payment')
    expect(claimed.paymentRef).toBe(checkout.paymentRef)

    await driver.pay(page)
    await expect(page).toHaveURL(new RegExp(`/tables/${table.id}`), { timeout: 45_000 })
    await expect(page.getByRole('heading', { name: 'Payment received — your tab is closed' })).toBeVisible({
      timeout: 45_000,
    })
    return { site, table, tab, checkout }
  }

  test(`guest runs a two-round tab and pays venue total + fee on the ${driver.label} page @critical`, async ({
    page,
    context,
    pageErrors,
  }) => {
    const { site, tab, checkout } = await payTab(page, context)

    // The receipt, opened by URL (the paid screen's own link is the regression test below).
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
      refPrefix: driver.refPrefix,
    }
    await assertSettled({ kind: 'tab', id: tab.id, rounds: 2, paid })
    await webhook(driver, checkout.paymentRef, 'paid')
    await assertSettled({ kind: 'tab', id: tab.id, rounds: 2, paid })
    expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
  })

  test('back from the hosted page, the paid screen shows the total and links to the receipt', async ({
    page,
    context,
  }) => {
    // REGRESSION (fixed in track 036; was:) product gap on every REDIRECT rail (Mollie / Stripe / Viva), no track gap id.
    // apps/user/app/(app)/tables/[tableId]/view.tsx keeps the paid total and the tab id in React state
    // set before the redirect (`handlePayClick`, :445-446). The hosted page is a full navigation, so
    // on return both are gone: the `tabReturn` poll sets `{ phase: 'paid', paidTotal: prePaidTotal }`
    // with `prePaidTotal` undefined (:373) and never sets `paidTabId` although it holds the id
    // (`tabReturnId`), so the link at :549 is not rendered. Observed: "Payment received — your tab is
    // closed" with no amount and no "View receipt" link (the demo rail, which never leaves the page,
    // shows both). Expected: the amount paid and the receipt link.
    const { tab } = await payTab(page, context)
    await page.waitForTimeout(1_000)
    await expect(page.getByText(money(GUEST_TOTAL))).toBeVisible({ timeout: 5_000 })
    await expect(page.getByRole('link', { name: 'View receipt' })).toHaveAttribute('href', `/tabs/${tab.id}/receipt`, {
      timeout: 5_000,
    })
  })
}
