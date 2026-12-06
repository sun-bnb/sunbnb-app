import { test, expect } from '../../fixtures'
import { backdate, runCleanup } from '../../support/cron'
import { prisma } from '../../support/prisma'
import { RAILS, railDriver } from '../../support/providers/rail'
import { reservationToCheckout } from '../../support/payables'
import { assertNoOrphans, assertSettled, publicAvailability } from '../../support/invariants'

/**
 * failures / cleanup-vs-late-payment — track 036 F1/F2 (gap G1, fixes M2 + M4).
 *
 * The 15-minute hold: `GET /api/reservations-cleanup` (partner app, cron) deletes a reservation
 * that is still `pending` / `processing` 15 minutes after it was created. The guest may be
 * sitting on the provider's hosted page at that moment, with a checkout that is still payable.
 *
 * Founder decision: THE MONEY IS NEVER LOST. Cleanup must not delete a reservation whose provider
 * checkout can still be paid — it first closes / asks the provider. So after "cleanup, then the
 * guest pays", EITHER the checkout was closed (the hosted page can no longer be paid: no booking,
 * no charge) OR the payment is honoured (a completed, invoiced booking) OR it is refunded.
 *
 *   invariant:  NOT ( provider says PAID  AND  no completed booking  AND  no refund )
 *
 * The cleanup calls are scoped to the test's own site (`?siteId=`, support/cron.ts).
 */

for (const rail of RAILS) {
  const driver = railDriver(rail)

  test.describe(`${rail}: the 15-minute cleanup and a checkout that is still open`, () => {
    test('a checkout younger than the hold is kept; an ABANDONED one is deleted and its seat is free again', async ({
      page,
      context,
    }) => {
      // BASELINE — green today, and it must stay green after M2: a checkout the guest walked away
      // from (never paid) has to be reaped, or the seat is blocked for ever.
      const { site, seats, reservationId, from, to, checkout } = await reservationToCheckout(
        page,
        context,
        rail,
        'f1-abandon',
      )
      const seat = seats[0]!.id
      const taken = async () => (await publicAvailability(site.id, from, to)).find((a) => a.itemId === seat)?.available

      expect(await runCleanup(site.id), 'inside the hold nothing is deleted').toMatchObject({ deleted: 0 })
      expect((await prisma.reservation.findUnique({ where: { id: reservationId } }))?.status).toBe('processing')
      expect(await taken(), 'the seat is held while the guest is paying').toBe(false)

      // The guest closes the tab and never pays; 16 minutes pass.
      await page.goto('about:blank')
      backdate('Reservation', reservationId, { createdAt: true, updatedAt: true }, 16)
      let swept = await runCleanup(site.id)

      if (driver.openCheckoutSurvivesCleanup) {
        // This provider cannot close a hosted checkout (Mollie: `isCancelable: false`), so while it
        // still reports the payment OPEN the booking must be kept — deleting it would lose a late
        // payment's booking. It is reaped once the provider says the payment is dead.
        expect(swept, `cleanup while the provider says open: ${JSON.stringify(swept)}`).toMatchObject({
          deleted: 0,
          skipped: 1,
          siteId: site.id,
        })
        expect((await prisma.reservation.findUnique({ where: { id: reservationId } }))?.status).toBe('processing')
        expect(await taken(), 'the seat stays held while the checkout can still be paid').toBe(false)
        // The payment dies at the provider. (Mollie expires it 15 minutes after creation; a test
        // cannot wait for that, so the guest backing out stands in for the expiry.) No webhook.
        await driver.open(page, checkout.paymentRef)
        await driver.fail(page, { returns: false })
        swept = await runCleanup(site.id)
      }

      expect(swept, `cleanup: ${JSON.stringify(swept)}`).toMatchObject({ deleted: 1, siteId: site.id })
      expect(await prisma.reservation.findUnique({ where: { id: reservationId } }), 'the stale row is gone').toBeNull()
      expect(await taken(), 'the seat is bookable again').toBe(true)
      await assertNoOrphans(site.id)
    })

    test('cleanup runs while the guest is on the hosted page, then the guest pays: the money is not lost @critical', async ({
      page,
      context,
    }) => {
      const { site, seats, email, reservationId, checkout, venueAmount, fee } = await reservationToCheckout(
        page,
        context,
        rail,
        'f1-late',
      )

      // 16 minutes later the guest is still looking at the hosted page; the cron fires.
      backdate('Reservation', reservationId, { createdAt: true, updatedAt: true }, 16)
      const swept = await runCleanup(site.id)

      // The guest now pays (and the provider's "paid" event is delivered).
      const providerPaid = await driver.tryPay(page)
      const webhook = providerPaid ? await driver.deliver(checkout.paymentRef, 'paid') : []
      await page.waitForTimeout(1_500)

      const booking = await prisma.reservation.findUnique({
        where: { id: reservationId },
        include: { invoices: true },
      })
      const completed = booking?.status === 'complete'
      // A refund is only looked for when it is the only thing left that could save the money.
      const refunded =
        providerPaid && !completed
          ? booking
            ? booking.status === 'refunded' || booking.refundedAt !== null
            : await driver.orphanRefunded(checkout.paymentRef, site.id, site.partner.userId)
          : false
      const observed =
        `cleanup ${JSON.stringify(swept)}; provider paid: ${providerPaid}; webhook HTTP ${JSON.stringify(webhook)}; ` +
        `booking: ${booking ? `${booking.status} (${booking.invoices.length} invoices)` : 'DELETED'}; refunded: ${refunded}`
      console.log(`[F1 ${rail}] ${observed}`)

      // GAP G1 (F1/F2; fixes M2 + M4). apps/partner/app/api/reservations-cleanup/route.ts:69-71
      // deletes a `processing` reservation 15 minutes after `createdAt` without asking the
      // provider whether its checkout can still be paid. Observed 2026-12-05 on the Viva stub:
      // cleanup `{ deleted: 1 }`; the hosted page still takes the payment; the paid webhook answers
      // 200 "received" and does nothing (apps/user/app/api/webhooks/viva/route.ts:61 —
      // `findPaymentEntity(ref)` is null → `received: true`), the return route sends the guest to
      // `/?payment=unknown` (apps/user/app/api/payment/viva/return/route.ts:69); no booking, no
      // invoice, no refund: the guest paid 10.49 EUR for nothing.
      // (Conditional on exactly that: the row deleted, the provider paid, no refund.)
      expect(providerPaid && !completed && !refunded, `money taken, no booking, no refund — ${observed}`).toBe(false)

      // Whichever way the product kept the invariant, the rest must agree with it.
      if (completed) {
        await assertSettled({
          kind: 'reservation',
          id: reservationId,
          paid: { venueAmount, fee, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
          guestEmail: email,
          seatIds: seats.map((s) => s.id),
        })
      } else if (!booking) {
        // Closed checkout, or an orphan payment that was refunded: nothing is invoiced for it.
        expect(await prisma.invoice.count({ where: { paymentRef: checkout.paymentRef } }), 'no invoice under the ref').toBe(0)
      }
      await assertNoOrphans(site.id)
    })
  })
}
