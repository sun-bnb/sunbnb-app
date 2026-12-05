import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { PARTNER_APP } from '../../support/env'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRestaurant, seedSite } from '../../support/seed'
import { placeRound } from '../../support/dine'
import { hydrated } from '../../support/pos'
import { assertSettled } from '../../support/invariants'

/**
 * cash / tab — a dine-in tab closed by STAFF for cash, from the kitchen screen
 * `/restaurants/[id]/orders?key=<SecurityToken.id>` ("Open tabs" → Settle cash → Collect).
 *
 * Settled: `TableTab.status = settled_cash`, table released, no payment ref, no Sunbnb fee, a
 * PARTNER receipt (`product = 'restaurant'`) and NO PLATFORM invoice. Unlike a cash seat sale
 * there is NO till entry: `till_entry` has no tab column and the settle action writes none.
 *
 * Seed facts: the token must carry `resources` ⊇ ['all'] (this page does not accept
 * 'manage_site') and belong to `Restaurant.partnerAccountId`.
 */
test('staff settle an open tab in cash: PARTNER receipt only, no fee, no PLATFORM invoice', async ({
  page,
  context,
}) => {
  const site = await seedSite({ provider: 'demo', paid: false, fees: { 'food-and-beverage': 0.35 } })
  const restaurant = await seedRestaurant({
    partner: PARTNERS.demo,
    site,
    dineIn: true,
    tables: [{ capacity: 4 }],
    menu: [{ name: 'E2E Paella', gross: 16 }],
  })
  const table = restaurant.tables[0]!
  const token = await seedManageToken(PARTNERS.demo)

  // The guest opens the tab from the table QR (one round) and does NOT pay.
  await withAnonId(context)
  await page.goto(`/tables/${table.id}`)
  await placeRound(page, 'E2E Paella')
  const tab = await prisma.tableTab.findFirstOrThrow({ where: { tableId: table.id } })
  expect(tab.status).toBe('open')

  // Staff side.
  await page.goto(`${PARTNER_APP}/restaurants/${restaurant.id}/orders?key=${token.id}`)
  const openTabs = page.getByRole('button', { name: /^open tabs/i })
  await expect(openTabs).toBeVisible({ timeout: 60_000 })
  await hydrated(openTabs)
  await openTabs.click()
  await expect(page.getByText('Table 1')).toBeVisible()
  await page.getByRole('button', { name: /^settle cash$/i }).click()
  await expect(page.getByText('Settle tab as cash?')).toBeVisible()
  await page.getByRole('button', { name: /^collect €16\.00$/i }).click()

  await expect
    .poll(async () => (await prisma.tableTab.findUnique({ where: { id: tab.id } }))?.status, {
      message: 'the tab is settled in cash',
      timeout: 30_000,
    })
    .toBe('settled_cash')
  await assertSettled({ kind: 'tab', id: tab.id, rounds: 1, cash: { venueAmount: 16 } })
})
