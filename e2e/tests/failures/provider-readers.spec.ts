import { test, expect } from '../../fixtures'
import { hydrated } from '../../support/pos'
import { prisma } from '../../support/prisma'
import { RAILS, railDriver } from '../../support/providers/rail'
import { rentalToCheckout } from '../../support/payables'

/**
 * failures / provider-readers — a self-test of the harness, not of the product.
 *
 * The money-loss tests in this folder end in "…and the provider did NOT refund it". That reading
 * comes from `RailDriver.orphanRefunded` (on the Viva stub: a probe row + a reversal event, see
 * support/providers/viva.ts). A reader that can only ever answer "no" would keep those tests red
 * for ever, so here it is shown both answers on a payment whose state is known:
 * a paid rental (→ not refunded), then the same payment after the guest's cancel refunded it.
 */

for (const rail of RAILS) {
  const driver = railDriver(rail)

  test(`${rail}: orphanRefunded says no for a paid payment and yes once it was refunded`, async ({ page, context }) => {
    const at = await rentalToCheckout(page, context, rail, 'reader')
    await driver.pay(page)
    await expect(page).toHaveURL(/\/reservations\/rental\//, { timeout: 45_000 })
    const group = () => prisma.rentalBooking.findMany({ where: { id: { in: at.bookingIds } } })
    for (const b of await group()) expect(b.status).toBe('complete')

    // While a payable holds the ref the reader refuses (it would be answering for the wrong row).
    await expect(driver.orphanRefunded(at.checkout.paymentRef, at.site.id, at.site.partner.userId)).rejects.toThrow(
      /still holds/,
    )

    // Detach the ref from the bookings (what a deleted / superseded payable looks like): PAID.
    const detach = () => prisma.rentalBooking.updateMany({ where: { id: { in: at.bookingIds } }, data: { paymentRef: null } })
    const attach = () =>
      prisma.rentalBooking.updateMany({ where: { id: { in: at.bookingIds } }, data: { paymentRef: at.checkout.paymentRef } })
    await detach()
    expect(await driver.orphanRefunded(at.checkout.paymentRef, at.site.id, at.site.partner.userId), 'paid, not refunded').toBe(false)
    await attach()

    // The guest cancels: the product refunds the payment in full at the provider.
    await page.goto(`/reservations/rental/${at.bookingIds[0]}?anonId=${at.anonId}`)
    const cancel = page.getByRole('button', { name: 'Cancel booking' })
    await expect(cancel).toBeVisible({ timeout: 30_000 })
    await hydrated(cancel)
    await cancel.click()
    await expect(page.getByText('Canceled', { exact: true })).toBeVisible({ timeout: 30_000 })

    await detach()
    expect(await driver.orphanRefunded(at.checkout.paymentRef, at.site.id, at.site.partner.userId), 'refunded').toBe(true)
    // The probe left nothing behind.
    expect(await prisma.order.count({ where: { paymentRef: at.checkout.paymentRef } })).toBe(0)
  })
}
