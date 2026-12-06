import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { hydrated } from './pos'
import { euro } from './booking'

// Driver for the online equipment-rental funnel (the Equipment view of /sites/[id], DAYS mode):
// one unit of each named item → "Reserve · €total" → the confirm step (which must show the venue
// subtotal, the Sunbnb service fee and the total BEFORE paying) → the guest's email → "Pay now".
// In demo mode the payment completes inline; on a real rail "Pay now" creates the provider
// checkout and sends the browser to the hosted page.

export async function rentItemsAndPayNow(
  page: Page,
  siteId: string,
  itemNames: string[],
  email: string,
  amounts: { venueTotal: number; fee: number },
): Promise<void> {
  const guestTotal = amounts.venueTotal + amounts.fee
  await page.goto(`/sites/${siteId}`)
  const add = (name: string) => page.getByRole('button', { name: `Add ${name}`, exact: true }).filter({ visible: true })
  await expect(add(itemNames[0]!)).toBeVisible({ timeout: 45_000 })
  await hydrated(add(itemNames[0]!))
  for (const name of itemNames) await add(name).click()

  const reserve = page.getByRole('button', { name: `Reserve · ${euro(guestTotal)}` }).filter({ visible: true })
  await expect(reserve).toBeVisible()
  await reserve.click()

  const form = page.locator('form').filter({ has: page.locator('#guest-email') }).filter({ visible: true })
  await expect(form.getByRole('heading', { name: 'Confirm your booking' })).toBeVisible()
  const row = (name: string) => form.locator('div').filter({ hasText: new RegExp(`^${name}€[0-9.]+$`) })
  await expect(row('Subtotal')).toHaveText(`Subtotal${euro(amounts.venueTotal)}`)
  await expect(row('Sunbnb service fee')).toHaveText(`Sunbnb service fee${euro(amounts.fee)}`)
  await expect(row('Total')).toHaveText(`Total${euro(guestTotal)}`)
  await form.locator('#guest-email').fill(email)
  await form.getByRole('button', { name: 'Pay now', exact: true }).click()
}

/**
 * "Cancel booking" on a rental's page (`cancelRentalBooking`). `canceled` = the page shows the
 * group canceled; `refund_failed` = the action answered "Refund failed — please contact support"
 * (the provider refused the refund: nothing was canceled).
 */
export async function cancelRentalOnItsPage(
  page: Page,
  bookingId: string,
  anonId: string,
): Promise<'canceled' | 'refund_failed'> {
  await page.goto(`/reservations/rental/${bookingId}?anonId=${anonId}`)
  const cancel = page.getByRole('button', { name: 'Cancel booking' })
  await expect(cancel).toBeVisible({ timeout: 45_000 })
  await hydrated(cancel)
  await cancel.click()
  const canceled = page.getByText('Canceled', { exact: true })
  const refundFailed = page.getByText('Refund failed — please contact support')
  await expect(canceled.or(refundFailed).first()).toBeVisible({ timeout: 30_000 })
  if (await refundFailed.isVisible()) return 'refund_failed'
  await expect(cancel).toHaveCount(0)
  return 'canceled'
}

/**
 * PRODUCT DEFECT (found by track 036 P1b, 2026-12-06; not fixed — product code is out of the e2e
 * scope). apps/user/app/api/_lib/payment-provider.ts:203-206 — `issueRefund`'s Mollie branch calls
 * `client.paymentRefunds.create({ paymentId, amount })` WITHOUT `testmode: true`, although the
 * payment is fetched with it one line earlier (`getMolliePaymentForRefund`, _lib/mollie.ts:152).
 * With an OAuth token Mollie then answers "Payment tr_… exists, but the wrong mode is used. Try
 * switching live / test API keys." So in every NON-production environment (local, preview,
 * test.sunbnb.app — all Mollie test mode) a consumer-side full refund on the Mollie rail fails:
 * `cancelRentalBooking` returns "Refund failed — please contact support" and the booking stays
 * `complete`. Production (live mode, no flag needed) is not affected. The data-layer twin
 * (`refundMolliePayment`, packages/data/src/refund.ts:166) and the partner twin
 * (apps/partner/app/api/_lib/mollie.ts:524) both pass the flag.
 * Expected: the refund is created and the group is canceled. Fix: add
 * `...(isTestMode() && { testmode: true })` to that call.
 */
export const MOLLIE_CONSUMER_REFUND_TESTMODE_DEFECT =
  'PRODUCT DEFECT apps/user/app/api/_lib/payment-provider.ts:203 — issueRefund (Mollie) creates the refund without ' +
  '`testmode: true`: in Mollie test mode the consumer cancel answers "Refund failed — please contact support" ' +
  '(see MOLLIE_CONSUMER_REFUND_TESTMODE_DEFECT in support/rental.ts)'
