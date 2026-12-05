import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { placeRound } from '../../support/dine'
import { assertSettled } from '../../support/invariants'

/**
 * demo / dine-in-tab — the table QR `/tables/[tableId]`: two rounds on one tab, "Close & pay",
 * demo payment, receipt at `/tabs/[tabId]/receipt`; plus the legacy alias
 * `/sites/[id]/dine/[tableId]`.
 *
 * The tab is ONE payment, so it carries the Sunbnb fee once, shown in the "Confirm payment"
 * sheet before paying. Settled: `TableTab.status = paid`, `open_table_id` NULLed, the fee
 * snapshot, one `Order` per round, a PARTNER invoice (venue total) + a B2C PLATFORM invoice to
 * the guest (the fee), both by `tableTabId` and both `product = 'restaurant'`. No email is sent.
 *
 * Seed facts: `Restaurant.dineInEnabled`, an `active` table, `MenuItem` rows with CUID-shaped
 * ids, the `restaurants` feature flag (ON by default in development) and a plan granting
 * FOOD_AND_BEVERAGE. The fee is the `food-and-beverage` service code: a LINKED restaurant
 * (`Restaurant.siteId`) resolves it through the site rail, so a site-level fee row makes it
 * deterministic; a standalone restaurant resolves partnerAccount → settings.
 */

const FEE = 0.35
const money = (n: number) => `${n.toFixed(2)} €`

async function seedDineIn() {
  const site = await seedSite({ provider: 'demo', paid: false, fees: { 'food-and-beverage': FEE } })
  const restaurant = await seedRestaurant({
    partner: PARTNERS.demo,
    site,
    dineIn: true,
    tables: [{ capacity: 4 }],
    menu: [
      { name: 'E2E Paella', gross: 16 },
      { name: 'E2E Sangria', gross: 6.5 },
    ],
  })
  return { site, restaurant, table: restaurant.tables[0]! }
}

test('guest runs a two-round tab from the table QR and pays venue total + fee @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const { site, restaurant, table } = await seedDineIn()
  const anonId = await withAnonId(context)
  const venueTotal = 16 + 6.5
  const guestTotal = venueTotal + FEE

  await page.goto(`/tables/${table.id}`)
  await placeRound(page, 'E2E Paella')
  await expect(page.getByText('Round 1', { exact: true })).toBeVisible()
  await placeRound(page, 'E2E Sangria')
  await expect(page.getByText('Round 2', { exact: true })).toBeVisible()

  const tab = await prisma.tableTab.findFirstOrThrow({ where: { tableId: table.id } })
  expect(tab.status).toBe('open')
  expect(tab.openTableId, 'one open tab per table').toBe(table.id)
  expect(tab.anonId).toBe(anonId)

  // BEFORE paying: subtotal, the Sunbnb fee as its own line, and the total.
  await page.getByRole('button', { name: /close & pay/i }).click()
  const confirm = page.getByRole('dialog', { name: 'Confirm payment' })
  await expect(confirm).toBeVisible()
  await expect(confirm.getByText('Subtotal')).toBeVisible()
  await expect(confirm.getByText(money(venueTotal))).toBeVisible()
  await expect(confirm.getByText('Sunbnb service fee')).toBeVisible()
  await expect(confirm.getByText(money(FEE))).toBeVisible()
  await expect(confirm.getByText(money(guestTotal))).toBeVisible()
  await confirm.getByRole('button', { name: 'Pay now', exact: true }).click()

  await expect(page.getByRole('heading', { name: 'Payment received — your tab is closed' })).toBeVisible({
    timeout: 45_000,
  })

  // Receipt.
  await page.getByRole('link', { name: 'View receipt' }).click()
  await expect(page).toHaveURL(new RegExp(`/tabs/${tab.id}/receipt`))
  // The receipt names the linked venue, lists both rounds and the fee, and what was PAID.
  await expect(page.getByText(site.name)).toBeVisible()
  await expect(page.getByRole('cell', { name: 'E2E Paella x (1)' })).toBeVisible()
  await expect(page.getByRole('cell', { name: 'E2E Sangria x (1)' })).toBeVisible()
  await expect(page.getByRole('row', { name: /Sunbnb service fee/ })).toContainText('0.35 €')
  await expect(page.locator('body')).toContainText(new RegExp(`Total Paid\\s*${guestTotal.toFixed(2)} €`))

  const orders = await prisma.order.findMany({ where: { tabId: tab.id } })
  for (const o of orders) {
    expect(o.restaurantId).toBe(restaurant.id)
    expect(o.tableId).toBe(table.id)
    expect(o.paymentRef, 'each round is stamped with the tab ref').toMatch(/^pi_demo_/)
  }
  await assertSettled({ kind: 'tab', id: tab.id, rounds: 2, paid: { venueAmount: venueTotal, fee: FEE } })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('legacy /sites/[id]/dine/[tableId] redirects to the table QR, query preserved', async ({ page }) => {
  const { site, table } = await seedDineIn()
  await page.goto(`/sites/${site.id}/dine/${table.id}?src=card`)
  await expect(page).toHaveURL(new RegExp(`/tables/${table.id}\\?src=card$`))
  await expect(page.getByLabel('Add E2E Paella', { exact: true })).toBeVisible({ timeout: 45_000 })
})
