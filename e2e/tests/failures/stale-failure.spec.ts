import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { RAILS, railDriver } from '../../support/providers/rail'
import { createCheckouts, reservationToPayStep, tabToPayStep } from '../../support/payables'
import { assertSettled } from '../../support/invariants'

/**
 * failures / stale-failure — track 036 F4/F5 (gap G3, fix M1).
 *
 * A FAILURE event for an OLD provider payment must never touch the LIVE one: the handlers
 * (`handlePaymentFailed`, apps/user/app/api/_lib/payment-events.ts:119) run `pay.fail` / reset the
 * tab on the ENTITY named by the event, without comparing the event's ref with the entity's
 * current `paymentRef`.
 *
 * WHICH RAILS ARE EXPOSED TODAY. The entity is named by the payment METADATA on Mollie (and on
 * Stripe), so there a late failure of attempt A lands on the entity while attempt B is live — red.
 * On VIVA the webhook and the return route find the entity BY REF (`findPaymentEntity(vso_…)`),
 * and a superseded ref is stored nowhere, so the stale event finds nothing: these tests are GREEN
 * on the Viva rail today (2026-12-05) and are kept as the regression guard for M1 — once
 * `findPaymentEntity` falls back to the `PaymentAttempt` row, a stale Viva event WILL reach the
 * entity and only the ref comparison protects the live attempt.
 *
 * Who can have two attempts at all: a dine-in TAB reverts to `open` after a failed payment, so the
 * party can pay again (attempt A failed → attempt B). A reservation / order / rental cannot be
 * retried after `payment_failed` (`resolveCheckoutIntent` wants `pending` and a NULL ref — the
 * guest books again), so its only second attempt is the orphan of a double create (gap G2).
 */

for (const rail of RAILS) {
  const driver = railDriver(rail)

  test.describe(`${rail}: a late failure of a superseded payment`, () => {
    test('tab: attempt A failed, attempt B is being paid, A’s failure is replayed — B stays live and settles', async ({
      page,
      context,
    }) => {
      const at = await tabToPayStep(page, context, rail)
      const tab = () => prisma.tableTab.findUniqueOrThrow({ where: { id: at.tabId } })

      // Attempt A: the card is declined on the hosted page; the failure event reopens the tab.
      const [a] = await createCheckouts(context, rail, at.createBody)
      expect(a, `create A: ${JSON.stringify(a)}`).toMatchObject({ http: 200 })
      await page.goto(a!.checkoutUrl!)
      await driver.onCheckout(page)
      await driver.fail(page, { returns: false })
      expect(await driver.deliver(a!.paymentRef!, 'failed')).toEqual([200])
      expect(await tab(), 'a failed payment reopens the tab for a retry').toMatchObject({
        status: 'open',
        paymentRef: null,
        guestServiceFee: null,
      })

      // Attempt B: the party pays again and is on the hosted page.
      const [b] = await createCheckouts(context, rail, at.createBody)
      expect(b, `create B: ${JSON.stringify(b)}`).toMatchObject({ http: 200 })
      expect(b!.paymentRef).not.toBe(a!.paymentRef)
      expect(await tab()).toMatchObject({ status: 'pending_payment', paymentRef: b!.paymentRef })

      // The provider re-delivers A's failure (a retry, an "expired" follow-up) — twice.
      expect(await driver.deliver(a!.paymentRef!, 'failed', { times: 2 })).toEqual([200, 200])
      const after = await tab()
      console.log(`[F5 ${rail}] after A's stale failure: tab ${after.status}, ref ${after.paymentRef} (B = ${b!.paymentRef})`)
      expect(after.status, 'the live attempt is not reopened by a stale failure').toBe('pending_payment')
      expect(after.paymentRef, 'the live attempt keeps its ref').toBe(b!.paymentRef)
      expect(after.guestServiceFee, 'the live attempt keeps its fee snapshot').toBe(at.fee)

      // B is paid: it settles the tab.
      await page.goto(b!.checkoutUrl!)
      const checkout = await driver.onCheckout(page)
      await driver.pay(page, { returns: false })
      expect(await driver.deliver(b!.paymentRef!, 'paid')).toEqual([200])
      const paid = {
        venueAmount: at.venueAmount,
        fee: at.fee,
        paymentRef: b!.paymentRef!,
        providerAmount: checkout.amount,
        refPrefix: driver.refPrefix,
      }
      await assertSettled({ kind: 'tab', id: at.tabId, rounds: at.rounds, paid })
      // …and A's failure arriving once more, after the tab is paid, changes nothing.
      expect(await driver.deliver(a!.paymentRef!, 'failed')).toEqual([200])
      await assertSettled({ kind: 'tab', id: at.tabId, rounds: at.rounds, paid })
    })

    test('reservation: the orphan of a double create fails — the live payment is untouched and settles', async ({
      page,
      context,
    }) => {
      const at = await reservationToPayStep(page, context, rail, 'f4-stale')
      const reservation = () => prisma.reservation.findUniqueOrThrow({ where: { id: at.reservationId } })

      const results = await createCheckouts(context, rail, at.createBody, 2)
      const refs = [...new Set(results.filter((r) => r.http === 200).map((r) => r.paymentRef!))]
      const live = (await reservation()).paymentRef!
      const orphan = refs.find((r) => r !== live)
      console.log(
        `[F4 ${rail}] creates: ${results.map((r) => `${r.http} ${r.paymentRef ?? r.error}`).join(' | ')}; live ref: ${live}`,
      )
      // No second provider payment (the race was not hit, or gap G2 is fixed — M1): a reservation
      // has no other way to a superseded attempt, the scenario cannot be built.
      test.skip(!orphan, 'only one provider payment was minted: no superseded attempt to fail (see double-create.spec.ts)')

      // The orphan fails at the provider and its failure event is delivered (twice).
      await page.goto(results.find((r) => r.paymentRef === orphan)!.checkoutUrl!)
      await driver.onCheckout(page)
      await driver.fail(page, { returns: false })
      expect(await driver.deliver(orphan!, 'failed', { times: 2 })).toEqual([200, 200])
      const after = await reservation()
      console.log(`[F4 ${rail}] after the orphan's failure: reservation ${after.status}, ref ${after.paymentRef} (live = ${live})`)
      expect(after.status, 'the live attempt is not failed by a stale failure').toBe('processing')
      expect(after.paymentRef, 'the live attempt keeps its ref').toBe(live)

      // The live payment is paid: the booking settles under it.
      await page.goto(results.find((r) => r.paymentRef === live)!.checkoutUrl!)
      const checkout = await driver.onCheckout(page)
      await driver.pay(page, { returns: false })
      expect(await driver.deliver(live, 'paid')).toEqual([200])
      await assertSettled({
        kind: 'reservation',
        id: at.reservationId,
        paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef: live, providerAmount: checkout.amount },
        guestEmail: at.email,
        seatIds: at.seats.map((s) => s.id),
      })
    })
  })
}
