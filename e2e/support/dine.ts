import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { hydrated } from './pos'

// Driver for the dine-in table page of the user app (`/tables/[tableId]`, the `Dine` strings).

/** Add one item to the cart and send the round to the kitchen ("Order received"). */
export async function placeRound(page: Page, itemName: string): Promise<void> {
  const add = page.getByLabel(`Add ${itemName}`, { exact: true })
  await expect(add).toBeVisible({ timeout: 45_000 })
  await hydrated(add)
  await add.click()
  const sheet = page.getByRole('dialog', { name: 'Review your order' })
  // A click that lands before the page is interactive is swallowed (seen on the deployed page): retry until the sheet opens.
  await expect(async () => {
    await page.getByRole('button', { name: /review order/i }).click({ timeout: 5_000 })
    await expect(sheet).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 45_000 })
  await sheet.getByRole('button', { name: 'Place order', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Order received' })).toBeVisible({ timeout: 30_000 })
  await expect(sheet).toHaveCount(0)
}
