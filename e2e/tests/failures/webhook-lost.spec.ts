import { test, expect } from '../../fixtures'
import { backdate, runReconcile, type ReconcileResults } from '../../support/cron'
import { prisma } from '../../support/prisma'
import { CONFIRMATION_SUBJECT, emailsTo } from '../../support/outbox'
import { RAILS, railDriver } from '../../support/providers/rail'
import {
  createCheckouts,
  depositToCheckout,
  orderToCheckout,
  rentalToCheckout,
  reservationToCheckout,
  tabToCheckout,
} from '../../support/payables'
import {
  assertNoOrphans,
  assertSettled,
  publicAvailability,
  publicRentalAvailability,
  publicTableSlots,
} from '../../support/invariants'

/**
 * failures / webhook-lost — track 036 F16/F18 (baseline) and F11/F12 (gap G7, fix M5).
 *
 * "Browser closed, webhook lost": the guest resolves the payment on the hosted page, the browser
 * never reaches the return route and NO webhook is delivered. Nothing has told the product. The
 * reconcile job (`/api/reconcile`, every 15 min, rows untouched for 15 min) must finish it:
 *
 *   PAID   → the payable is settled exactly as if the webhook had arrived (`assertSettled`);
 *   FAILED → the payable reaches its failure state, what it held is free, the guest can retry.
 *
 * One test per payable kind and outcome. Reconcile is scoped to the test's site
 * (`runReconcile(siteId)`), so the buckets count exactly this test's payable.
 *
 * Expected RED today (G7): a FAILED rental (the rental sweep is `paidOnly`,
 * apps/user/app/api/reconcile/route.ts:234) and a FAILED table deposit (`handlePaymentFailed` has no
 * `table-deposit` branch, apps/user/app/api/_lib/payment-events.ts:119-154) never resolve.
 */

const STALE_MINUTES = 16
const bucket = (processed: number, failed: number) => ({ processed, failed, errors: 0 })
const only = (kind: keyof ReconcileResults, processed: number, failed: number) => {
  const none = bucket(0, 0)
  return { reservations: none, orders: none, rentals: none, tabs: none, deposits: none, [kind]: bucket(processed, failed) }
}

for (const rail of RAILS) {
  const driver = railDriver(rail)

  test.describe(`${rail}: PAID at the provider, no return, no webhook → reconcile settles it`, () => {
    test('sunbed reservation @critical', async ({ page, context }) => {
      const at = await reservationToCheckout(page, context, rail, 'f16-res')
      await driver.pay(page, { returns: false })
      await page.waitForTimeout(1_000)
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: at.reservationId } })).status).toBe('processing')

      // Inside the 15-minute window reconcile leaves it alone.
      expect(await runReconcile(at.site.id)).toEqual(only('reservations', 0, 0))
      backdate('Reservation', at.reservationId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('reservations', 1, 0))

      const settled = {
        kind: 'reservation' as const,
        id: at.reservationId,
        paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef: at.checkout.paymentRef, providerAmount: at.checkout.amount },
        guestEmail: at.email,
        seatIds: at.seats.map((s) => s.id),
      }
      await assertSettled(settled)
      await assertNoOrphans(at.site.id)
      // A second pass and the webhook finally arriving change nothing.
      expect(await runReconcile(at.site.id)).toEqual(only('reservations', 0, 0))
      expect(await driver.deliver(at.checkout.paymentRef, 'paid')).toEqual([200])
      await assertSettled(settled)
    })

    test('F&B order', async ({ page, context }) => {
      const at = await orderToCheckout(page, context, rail)
      await driver.pay(page, { returns: false })
      backdate('Order', at.orderId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('orders', 1, 0))

      const settled = {
        kind: 'order' as const,
        id: at.orderId,
        paid: {
          venueAmount: at.venueAmount,
          fee: at.fee,
          paymentRef: at.checkout.paymentRef,
          providerAmount: at.checkout.amount,
          refPrefix: driver.refPrefix,
        },
      }
      await assertSettled(settled)
      expect(await runReconcile(at.site.id)).toEqual(only('orders', 0, 0))
      await assertSettled(settled)
    })

    test('rental group', async ({ page, context }) => {
      const at = await rentalToCheckout(page, context, rail, 'f16-rental')
      await driver.pay(page, { returns: false })
      for (const id of at.bookingIds) backdate('RentalBooking', id, { updatedAt: true }, STALE_MINUTES)
      // One payment per group: swept once, not once per booking.
      expect(await runReconcile(at.site.id)).toEqual(only('rentals', 1, 0))

      const settled = {
        kind: 'rental-group' as const,
        siteId: at.site.id,
        bookingIds: at.bookingIds,
        paid: {
          venueAmount: at.venueAmount,
          fee: at.fee,
          paymentRef: at.checkout.paymentRef,
          providerAmount: at.checkout.amount,
          refPrefix: driver.refPrefix,
        },
        guestEmail: at.email,
      }
      await assertSettled(settled)
      expect(await runReconcile(at.site.id)).toEqual(only('rentals', 0, 0))
      await assertSettled(settled)
    })

    test('dine-in tab', async ({ page, context }) => {
      const at = await tabToCheckout(page, context, rail)
      await driver.pay(page, { returns: false })
      backdate('table_tab', at.tabId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('tabs', 1, 0))

      const settled = {
        kind: 'tab' as const,
        id: at.tabId,
        rounds: at.rounds,
        paid: {
          venueAmount: at.venueAmount,
          fee: at.fee,
          paymentRef: at.checkout.paymentRef,
          providerAmount: at.checkout.amount,
          refPrefix: driver.refPrefix,
        },
      }
      await assertSettled(settled)
      expect(await runReconcile(at.site.id)).toEqual(only('tabs', 0, 0))
      await assertSettled(settled)
    })

    test('table deposit', async ({ page, context }) => {
      const at = await depositToCheckout(page, context, rail, 'f16-deposit')
      await driver.pay(page, { returns: false })
      backdate('table_reservation', at.tableReservationId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('deposits', 1, 0))

      const settled = {
        kind: 'table-deposit' as const,
        id: at.tableReservationId,
        depositAmount: at.depositAmount,
        paymentRef: at.checkout.paymentRef,
        providerAmount: at.checkout.amount,
        guestEmail: at.email,
        restaurantName: at.restaurant.name,
      }
      await assertSettled(settled)
      expect(await runReconcile(at.site.id)).toEqual(only('deposits', 0, 0))
      await assertSettled(settled)
    })
  })

  test.describe(`${rail}: FAILED at the provider, no return, no webhook → reconcile fails it, the guest can retry`, () => {
    test('sunbed reservation: payment_failed, the seat is free again', async ({ page, context }) => {
      const at = await reservationToCheckout(page, context, rail, 'f16-res-fail')
      await driver.fail(page, { returns: false })
      backdate('Reservation', at.reservationId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('reservations', 0, 1))

      const r = await prisma.reservation.findUniqueOrThrow({ where: { id: at.reservationId }, include: { invoices: true } })
      expect(r.status).toBe('payment_failed')
      expect(r.invoices.length, 'no invoice for a failed payment').toBe(0)
      expect(emailsTo(at.email, CONFIRMATION_SUBJECT).length, 'no confirmation email').toBe(0)
      // Retry = book again: the seat is offered to everyone, this guest included.
      const availability = await publicAvailability(at.site.id, at.from, at.to)
      expect(availability.find((a) => a.itemId === at.seats[0]!.id)?.available, 'the seat is bookable again').toBe(true)
    })

    test('F&B order: payment_failed, nothing invoiced', async ({ page, context }) => {
      const at = await orderToCheckout(page, context, rail)
      await driver.fail(page, { returns: false })
      backdate('Order', at.orderId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('orders', 0, 1))

      const o = await prisma.order.findUniqueOrThrow({ where: { id: at.orderId }, include: { invoices: true } })
      expect(o.status).toBe('payment_failed')
      expect(o.invoices.length, 'no invoice for a failed order').toBe(0)
      expect(await prisma.invoice.count({ where: { paymentRef: at.checkout.paymentRef } })).toBe(0)
      // Retry = order again (a failed order is not re-payable; the menu stays open on the booking).
    })

    test('dine-in tab: reopened, the party can pay again', async ({ page, context }) => {
      const at = await tabToCheckout(page, context, rail)
      await driver.fail(page, { returns: false })
      backdate('table_tab', at.tabId, { updatedAt: true }, STALE_MINUTES)
      expect(await runReconcile(at.site.id)).toEqual(only('tabs', 0, 1))

      expect(await prisma.tableTab.findUniqueOrThrow({ where: { id: at.tabId } })).toMatchObject({
        status: 'open',
        paymentRef: null,
        guestServiceFee: null,
      })
      expect(await prisma.invoice.count({ where: { tableTabId: at.tabId } })).toBe(0)
      // Retry: a new provider payment can be created for the tab.
      const [retry] = await createCheckouts(context, at.createBody)
      expect(retry, `retry: ${JSON.stringify(retry)}`).toMatchObject({ http: 200 })
      expect(retry!.paymentRef).not.toBe(at.checkout.paymentRef)
    })

    test('rental group: payment_failed, the stock is free again', async ({ page, context }) => {
      const at = await rentalToCheckout(page, context, rail, 'f11-rental-fail')
      await driver.fail(page, { returns: false })
      for (const id of at.bookingIds) backdate('RentalBooking', id, { updatedAt: true }, STALE_MINUTES)
      const result = await runReconcile(at.site.id)
      const group = await prisma.rentalBooking.findMany({ where: { id: { in: at.bookingIds } } })
      const statuses = group.map((b) => b.status)
      console.log(`[F11 ${rail}] reconcile ${JSON.stringify(result.rentals)}; rental statuses: ${statuses.join(', ')}`)

      // GAP G7 (F11; fix M5). The rental sweep is `paidOnly`
      // (apps/user/app/api/reconcile/route.ts:234 — `reconcileRef(…, { paidOnly: true })`): a failed
      // or expired online rental is "left to the webhook / poll", so with the webhook lost and
      // the browser closed nothing ever resolves it. Observed 2026-12-05 (Viva stub): reconcile
      // reports rentals `{ processed: 0, failed: 0, errors: 0 }`, both bookings stay `processing`
      // with the dead ref for ever.
      // (Conditional on exactly "still processing, untouched by the sweep".)
      test.fail(
        statuses.every((s) => s === 'processing') && result.rentals.failed === 0 && result.rentals.errors === 0,
        'F11/G7: reconcile never resolves a FAILED online rental (paid-only sweep)',
      )
      expect(result).toEqual(only('rentals', 0, 1))
      expect(statuses, 'the group is marked failed').toEqual(['payment_failed', 'payment_failed'])
      expect(await prisma.invoice.count({ where: { paymentRef: at.checkout.paymentRef } })).toBe(0)
      const stock = await publicRentalAvailability(at.site.id, at.bookings[0]!.from, at.bookings[0]!.to)
      expect(stock.find((s) => s.rentalItemId === at.kayak.id)?.availableQuantity, 'kayaks free again').toBe(at.kayak.totalQuantity)
      expect(stock.find((s) => s.rentalItemId === at.board.id)?.availableQuantity, 'boards free again').toBe(at.board.totalQuantity)
    })

    test('table deposit: the hold is resolved — the guest can pay again or the table is released', async ({
      page,
      context,
    }) => {
      const at = await depositToCheckout(page, context, rail, 'f12-deposit-fail')
      await driver.fail(page, { returns: false })
      backdate('table_reservation', at.tableReservationId, { updatedAt: true }, STALE_MINUTES)
      const result = await runReconcile(at.site.id)
      const tr = await prisma.tableReservation.findUniqueOrThrow({ where: { id: at.tableReservationId } })
      console.log(
        `[F12 ${rail}] reconcile ${JSON.stringify(result.deposits)}; table reservation ${tr.status} / deposit ${tr.depositStatus} / ref ${tr.paymentRef}`,
      )

      // Can the guest pay again? Is the table offered again?
      const [retry] = await createCheckouts(context, at.createBody)
      const slots = await publicTableSlots(at.restaurant.id, at.date, tr.partySize)
      const slot = slots.find((s) => new Date(s.from).getTime() === tr.from.getTime())
      const released = !!slot && !!tr.tableId && slot.availableTableIds.includes(tr.tableId)

      // GAP G7 (F12; fix M5). A failed deposit has no failure branch: `handlePaymentFailed`
      // (apps/user/app/api/_lib/payment-events.ts:119-154) does nothing for `table-deposit`, although
      // reconcile COUNTS it as failed. Observed 2026-12-05 (Viva stub): reconcile reports deposits
      // `{ processed: 0, failed: 1 }`, yet the booking stays `pending_payment` / deposit `pending`
      // with the dead ref; a new checkout is refused (409 "This item cannot be paid in its current
      // state" — the ref is still set) and the table stays blocked. The only reaper,
      // `/api/cron/table-deposit-cleanup`, is not scheduled.
      // (Conditional on exactly that wedge.)
      test.fail(
        tr.status === 'pending_payment' && tr.depositStatus === 'pending' && tr.paymentRef === at.checkout.paymentRef &&
          retry!.http === 409 && !released,
        'F12/G7: a FAILED table deposit never resolves — the booking keeps the dead ref, cannot be re-paid and blocks the table',
      )
      expect(result).toEqual(only('deposits', 0, 1))
      expect(
        retry!.http === 200 || released,
        `the guest can pay again (create → HTTP ${retry!.http} "${retry!.error ?? ''}") or the table is released (${released})`,
      ).toBe(true)
      expect(tr.depositStatus, 'a failed deposit is never held').not.toBe('held')
      expect(await prisma.invoice.count({ where: { paymentRef: at.checkout.paymentRef } })).toBe(0)
    })
  })
}
