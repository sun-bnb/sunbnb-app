import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { hydrated } from './pos'
import { PARTNER_APP } from './env'

// Partner manage-grid driving helpers, ported from the verifier-sunbnb skill's handle.mjs so
// the next e2e test (manage-grid reserve → DB assert) can reuse them under the runner instead
// of re-deriving the grid mechanics. NOT exercised by the smoke test yet — staged for growth.
//
// The manage page is token-gated and session-less:  /sites/<siteId>/manage/sunbeds?key=<SecurityToken.id>
// Seats render as "NNN-1" labelled <div>s; parcel tabs are text (not buttons); multiselect is a
// long-press on the first seat (enters multiselect), then taps on the rest.

/**
 * Build the token-gated manage GRID URL for a site. The grid lives at `/manage/sunbeds`; bare
 * `/manage` is a landing page.
 */
export function manageUrl(siteId: string, token: string): string {
  return `${PARTNER_APP}/sites/${siteId}/manage/sunbeds?key=${token}`
}

/**
 * Long-press a manage-grid seat (by its "NNN-1" label) to ENTER multiselect.
 * view.tsx LONG_PRESS_MS ≈ 450; hold 650ms. Must not move (pointer down → up, same spot).
 */
export async function longPress(page: Page, label: string, ms = 650): Promise<void> {
  const el = page.getByText(label, { exact: true }).first()
  const b = await el.boundingBox()
  if (!b) throw new Error(`seat label not found: ${label}`)
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
  await page.mouse.up()
}

/** Multiselect manage-grid seats: long-press the first (enters multiselect), tap the rest. */
export async function multiselect(page: Page, labels: string[]): Promise<void> {
  await longPress(page, labels[0])
  await page.waitForTimeout(300)
  for (const l of labels.slice(1)) {
    await page.getByText(l, { exact: true }).first().click()
  }
  await page.waitForTimeout(300)
}

// ─── Track 036: seat-level driving (BedDetail) ───────────────────────────────
//
// Each seat is a `<button data-item-id="<InventoryItem.id>">`. A tap opens BedDetail (a docked
// right panel at the suite's 1100px viewport): on a PAID site a free seat offers
// "Walk-in — how are they paying?" → Cash / Card (QR); a settled cash walk-in offers Refund.
// The token needs `resources` ⊇ ['all'] (seedManageToken). No worker, PIN or till session is
// required; a worker can be preset with localStorage `sunbnb-manage-worker-<siteId>`.

export function seat(page: Page, itemId: string): Locator {
  return page.locator(`[data-item-id="${itemId}"]`)
}

/** Open the manage grid and wait until the given seat is rendered and hydrated. */
export async function openManage(page: Page, siteId: string, token: string, itemId?: string): Promise<void> {
  await page.goto(manageUrl(siteId, token))
  if (itemId) {
    await expect(seat(page, itemId)).toBeVisible({ timeout: 60_000 })
    await hydrated(seat(page, itemId))
  }
}

/**
 * Tap a seat until its detail panel shows `opened` (something only that panel renders). A tap
 * right after the grid mounts can be swallowed by the grid's pointer handling (long-press /
 * pan detection), so the tap is repeated — only while the panel is still closed.
 */
export async function tapSeat(page: Page, itemId: string, opened: Locator): Promise<void> {
  await expect(async () => {
    if (!(await opened.isVisible())) await seat(page, itemId).click({ timeout: 3_000 })
    await expect(opened).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
}

/** Preset the manage page's current worker (what the "Set worker" picker stores). */
export async function presetWorker(page: Page, siteId: string, employeeId: string): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        /* opaque origin */
      }
    },
    [`sunbnb-manage-worker-${siteId}`, employeeId] as const,
  )
}

/** Manage → the Rentals view → "+ Rent Out" modal is open. */
export async function openRentOut(page: Page): Promise<Locator> {
  const rentOut = page.getByRole('button', { name: '+ Rent Out' })
  // With seats on the site the grid opens first; the floating 🏄 button switches to Rentals.
  const switcher = page.getByRole('button', { name: 'Rentals', exact: true })
  await expect(rentOut.or(switcher).first()).toBeVisible({ timeout: 60_000 })
  if (!(await rentOut.isVisible())) {
    await hydrated(switcher)
    await switcher.click()
  }
  await expect(rentOut).toBeVisible()
  await hydrated(rentOut)
  const heading = page.getByRole('heading', { name: '🏄 Rent Out' })
  // The view re-mounts when its data arrives, so a first click can land on a stale button.
  await expect(async () => {
    if (!(await heading.isVisible())) await rentOut.click({ timeout: 3_000 })
    await expect(heading).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
  return heading
}

/**
 * In the Rent Out modal: make sure exactly ONE unit of the item is in the cart. A site with a
 * single rental item opens with it preselected (a tap on its card would add a second unit).
 */
export async function pickRentalItem(page: Page, itemName: string): Promise<void> {
  const go = page.getByRole('button', { name: /^GO — €/ })
  const picked = await go
    .waitFor({ state: 'visible', timeout: 2_000 })
    .then(() => true)
    .catch(() => false)
  if (!picked) await page.getByRole('button', { name: new RegExp(itemName) }).click()
  await expect(go).toBeVisible()
}
