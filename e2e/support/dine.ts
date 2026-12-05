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
  await page.getByRole('button', { name: /review order/i }).click()
  const sheet = page.getByRole('dialog', { name: 'Review your order' })
  await sheet.getByRole('button', { name: 'Place order', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Order received' })).toBeVisible({ timeout: 30_000 })
  await expect(sheet).toHaveCount(0)
}
