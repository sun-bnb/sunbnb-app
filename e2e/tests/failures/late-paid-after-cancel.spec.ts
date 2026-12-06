import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { hydrated } from '../../support/pos'
import { emailsTo, RENTAL_CONFIRMATION_SUBJECT } from '../../support/outbox'
import { RAILS, railDriver } from '../../support/providers/rail'
import { rentalToCheckout } from '../../support/payables'
import { publicRentalAvailability } from '../../support/invariants'

/**
 * failures / late-paid-after-cancel — track 036 F9 (gap G6, fix M4).
 *
 * The guest cancels a booking while its checkout is still open in another tab, then pays there
 * anyway (or the provider's "paid" event simply arrives late). Founder decision: money for
 * something that is no longer bookable is REFUNDED AUTOMATICALLY, in full, and the guest is told —
 * the canceled booking is NOT revived, its stock stays free.
 *
 * Driven on a rental, the one payable with a consumer cancel control ("Cancel booking" on
 * /reservations/rental/[id]; `cancelRentalBooking` cancels a not-yet-paid group without a refund).
 */

for (const rail of RAILS) {
  const driver = railDriver(rail)

  test(`${rail}: rental canceled while its checkout is open, then paid — not revived, refunded, stock free`, async ({
    page,
    context,
  }) => {
    const { site, kayak, board, anonId, email, checkout, bookings, bookingIds } = await rentalToCheckout(
      page,
      context,
      rail,
      'f9-cancel',
    )
    const group = () => prisma.rentalBooking.findMany({ where: { id: { in: bookingIds } }, orderBy: { id: 'asc' } })
    const stock = async () => {
      const s = await publicRentalAvailability(site.id, bookings[0]!.from, bookings[0]!.to)
      return [
        s.find((x) => x.rentalItemId === kayak.id)?.availableQuantity,
        s.find((x) => x.rentalItemId === board.id)?.availableQuantity,
      ]
    }

    // In a second tab the guest opens the booking and cancels it; the hosted page stays open.
    const other = await context.newPage()
    await other.goto(`/reservations/rental/${bookingIds[0]}?anonId=${anonId}`)
    const cancel = other.getByRole('button', { name: 'Cancel booking' })
    await expect(cancel).toBeVisible({ timeout: 45_000 })
    await hydrated(cancel)
    await cancel.click()
    await expect(other.getByText('Canceled', { exact: true })).toBeVisible({ timeout: 30_000 })
    await other.close()
    for (const b of await group()) expect(b.status, `rental ${b.id} is canceled`).toBe('canceled')
    expect(await stock(), 'the canceled units are free').toEqual([kayak.totalQuantity, board.totalQuantity])

    // Back on the hosted page the guest pays; the provider's event is delivered.
    const providerPaid = await driver.tryPay(page)
    if (providerPaid) expect(await driver.deliver(checkout.paymentRef, 'paid')).toEqual([200])
    await page.waitForTimeout(1_500)
    const afterPaid = await group()
    const revived = afterPaid.every((b) => b.status === 'complete')

    // Did the money go back? Where the provider can be asked, ask it. Otherwise (the stub): the
    // group still holds the ref, so the provider's own "reversal" event reaches it — the webhook
    // writes `refunded` only when the RE-FETCHED payment is refunded.
    if (providerPaid) expect(await driver.deliver(checkout.paymentRef, 'refunded')).toEqual([200])
    const final = await group()
    const refunded =
      providerPaid &&
      (driver.read ? (await driver.read(checkout.paymentRef)).refunded : final.every((b) => b.status === 'refunded'))
    const invoices = await prisma.invoice.findMany({ where: { paymentRef: checkout.paymentRef } })
    const observed =
      `provider paid: ${providerPaid}; after the paid event: [${afterPaid.map((b) => b.status).join(', ')}]; ` +
      `after the reversal event: [${final.map((b) => b.status).join(', ')}]; refunded at the provider: ${refunded}; invoices under the ref: ${invoices.length}; ` +
      `stock [kayak, board]: ${JSON.stringify(await stock())}; confirmation emails: ${emailsTo(email, RENTAL_CONFIRMATION_SUBJECT).length}`
    console.log(`[F9 ${rail}] ${observed}`)

    // GAP G6 (F9; fix M4). `processConfirmedRentalBooking` (packages/data/src/payment.ts:1316) confirms
    // every booking sharing the ref whatever its status: a late "paid" turns a CANCELED group back
    // into `complete`, invoices it, emails a confirmation and takes the stock again — the guest is
    // charged for a booking they canceled and nothing is refunded. Observed 2026-12-05 (Viva stub):
    // statuses canceled → complete, 2 invoices, stock [2, 1], 1 "Equipment Rental Confirmed" email.
    // (Conditional on exactly the revival without a refund.)

    expect(providerPaid && !refunded, `the guest paid for a canceled booking and was not refunded — ${observed}`).toBe(false)
    for (const b of final) expect(['canceled', 'refunded'], `rental ${b.id} is not revived`).toContain(b.status)
    expect(await stock(), 'the canceled units stay free').toEqual([kayak.totalQuantity, board.totalQuantity])
    expect(emailsTo(email, RENTAL_CONFIRMATION_SUBJECT).length, 'no confirmation for a canceled booking').toBe(0)
    // Nothing is left invoiced: no invoice at all, or every invoice credited.
    const open = invoices.filter((i) => i.creditsInvoiceId === null)
    const credited = new Set(invoices.map((i) => i.creditsInvoiceId).filter(Boolean))
    expect(open.filter((i) => !credited.has(i.id)).length, 'no un-credited invoice for the canceled booking').toBe(0)
  })
}
