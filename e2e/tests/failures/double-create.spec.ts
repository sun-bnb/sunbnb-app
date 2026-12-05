import type { BrowserContext, Page } from '@playwright/test'
import { randomUUID } from 'crypto'
import { test, expect } from '../../fixtures'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { RAILS, railDriver, type Rail } from '../../support/providers/rail'
import {
  createCheckouts,
  orderToPayStep,
  reservationToPayStep,
  seedPendingRentalGroup,
  tabToPayStep,
  type CreateBody,
  type CreateResult,
} from '../../support/payables'
import { assertSettled, type SettledPayable } from '../../support/invariants'

/**
 * failures / double-create — track 036 F3 (gap G2, fix M1).
 *
 * A double click on "Pay now", two tabs, a client retry: two `POST /api/payment/create` for the
 * SAME pending payable, at the same time. Expected: exactly ONE provider payment is minted — the
 * second call gets a 409 or the SAME checkout — and paying it settles the payable.
 *
 * Today only the dine-in TAB has an atomic claim (`claimTabForPayment`, an `updateMany` on
 * `status = open`). For a reservation, an F&B order and a rental group, `resolveCheckoutIntent`
 * (packages/data/src/checkout.ts:148 / :194 / :232) reads "paymentRef is null", the adapter creates
 * the provider payment, and `recordStarted` (:461) writes the ref — three steps, no lock: both calls pass the check,
 * two provider payments exist, the entity keeps the ref of whichever write landed last, and the
 * other payment is an ORPHAN the guest can still pay.
 *
 * Each test fires the calls on the guest's own request context (same anon identity as the
 * booking), then pays as the guest whose browser followed the FIRST response.
 */

/** The distinct provider payments two concurrent creates produced. */
function minted(results: CreateResult[]): string[] {
  return [...new Set(results.filter((r) => r.http === 200).map((r) => r.paymentRef!))]
}

const summary = (results: CreateResult[]) =>
  results.map((r) => `${r.http}${r.paymentRef ? ` ${r.paymentRef}` : r.error ? ` "${r.error}"` : ''}`).join(' | ')

interface Scenario {
  rail: Rail
  page: Page
  context: BrowserContext
  body: CreateBody
  /** The entity's stored ref right now. */
  storedRef: () => Promise<string | null>
  settled: (paymentRef: string, providerAmount: number) => SettledPayable
  gap: string
}

/**
 * Two creates at once → exactly one provider payment → the guest pays the checkout their browser
 * was sent to → the payable settles under THAT payment.
 */
async function doubleCreateThenPay(s: Scenario): Promise<void> {
  const driver = railDriver(s.rail)
  expect(await s.storedRef(), 'no provider payment exists yet').toBeNull()

  const results = await createCheckouts(s.context, s.body, 2)
  const refs = minted(results)
  const stored = await s.storedRef()
  console.log(`[F3 ${s.rail} ${s.body.kind}] creates: ${summary(results)}; stored ref: ${stored}`)
  expect(refs.length, `at least one create succeeded: ${summary(results)}`).toBeGreaterThan(0)

  // GAP G2 (F3; fix M1) — see the file header. (Conditional on exactly two provider payments for
  // one payable, so any other breakage — a 500, no checkout at all — shows up red.)
  test.fail(refs.length === 2, s.gap)
  expect.soft(refs.length, `exactly ONE provider payment for one payable (${summary(results)})`).toBe(1)

  // The guest's browser followed one of the two responses. With two payments minted, take the
  // one the entity does NOT point at: that is the guest who loses their money today.
  const followed = refs.find((r) => r !== stored) ?? refs[0]!
  const followedUrl = results.find((r) => r.paymentRef === followed)!.checkoutUrl!
  expect(driver.refOfCheckoutUrl(followedUrl)).toBe(followed)
  await s.page.goto(followedUrl)
  const checkout = await driver.onCheckout(s.page)
  await driver.pay(s.page, { returns: false })
  expect(await driver.deliver(followed, 'paid')).toEqual([200])
  await s.page.waitForTimeout(1_000)

  // Every OTHER payment minted for this payable can no longer take the guest's money a second
  // time unnoticed — out of scope here (M4 auto-refund); this test pins the single mint.
  await assertSettled(s.settled(followed, checkout.amount))
}

for (const rail of RAILS) {
  test.describe(`${rail}: two concurrent checkout creates for one payable`, () => {
    test('sunbed reservation: one provider payment, and paying it settles the booking @critical', async ({
      page,
      context,
    }) => {
      const at = await reservationToPayStep(page, context, rail, 'f3-res')
      await doubleCreateThenPay({
        rail,
        page,
        context,
        body: at.createBody,
        storedRef: async () =>
          (await prisma.reservation.findUniqueOrThrow({ where: { id: at.reservationId } })).paymentRef,
        settled: (paymentRef, providerAmount) => ({
          kind: 'reservation',
          id: at.reservationId,
          paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef, providerAmount },
          guestEmail: at.email,
          seatIds: at.seats.map((x) => x.id),
        }),
        // Observed 2026-12-05 (Viva stub): both creates answer 200 with DIFFERENT `vso_` refs; the
        // reservation keeps one of them. The guest who pays the other one: the paid webhook is
        // acknowledged and dropped (webhooks/viva/route.ts:61, no entity owns that ref) — the
        // booking stays `processing` under the unpaid ref, no invoice.
        gap: 'F3/G2: two concurrent creates mint two provider payments for one reservation (packages/data/src/checkout.ts: paymentRef-null check, provider create and ref write are not atomic)',
      })
    })

    test('F&B order: one provider payment, and paying it settles the order', async ({ page, context }) => {
      const at = await orderToPayStep(page, context, rail)
      await doubleCreateThenPay({
        rail,
        page,
        context,
        body: at.createBody,
        storedRef: async () => (await prisma.order.findUniqueOrThrow({ where: { id: at.orderId } })).paymentRef,
        settled: (paymentRef, providerAmount) => ({
          kind: 'order',
          id: at.orderId,
          paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef, providerAmount, refPrefix: railDriver(rail).refPrefix },
        }),
        gap: 'F3/G2: two concurrent creates mint two provider payments for one F&B order (packages/data/src/checkout.ts, order branch)',
      })
    })

    test('rental group: one provider payment, and paying it settles the group', async ({ page, context }) => {
      // Bookings written as the booking action leaves them before the payment is created; the
      // creates carry the anonId in the body, as the client does.
      const anonId = randomUUID()
      const at = await seedPendingRentalGroup(rail, anonId, guestEmail('f3-rental'))
      await doubleCreateThenPay({
        rail,
        page,
        context,
        body: at.createBody,
        storedRef: async () =>
          (await prisma.rentalBooking.findUniqueOrThrow({ where: { id: at.bookingIds[0]! } })).paymentRef,
        settled: (paymentRef, providerAmount) => ({
          kind: 'rental-group',
          siteId: at.site.id,
          bookingIds: at.bookingIds,
          paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef, providerAmount, refPrefix: railDriver(rail).refPrefix },
          guestEmail: at.email,
        }),
        gap: 'F3/G2: two concurrent creates mint two provider payments for one rental group (packages/data/src/checkout.ts, rental branch)',
      })
    })

    test('dine-in tab: the second payer gets 409, one provider payment, the tab settles (baseline)', async ({
      page,
      context,
    }) => {
      // BASELINE — green today: the tab is claimed atomically BEFORE the provider is called
      // (`claimTabForPayment`, apps/user/app/api/payment/create/route.ts). Must stay green.
      const driver = railDriver(rail)
      const at = await tabToPayStep(page, context, rail)

      const results = await createCheckouts(context, at.createBody, 2)
      const refs = minted(results)
      expect(results.map((r) => r.http).sort(), `one wins, one is refused: ${summary(results)}`).toEqual([200, 409])
      expect(results.find((r) => r.http === 409)?.error).toBe('Payment already in progress')
      expect(refs.length, 'exactly one provider payment').toBe(1)
      const tab = await prisma.tableTab.findUniqueOrThrow({ where: { id: at.tabId } })
      expect(tab.status).toBe('pending_payment')
      expect(tab.paymentRef, 'the stored ref is the one payment that was minted').toBe(refs[0])

      // A third payer while the first is on the hosted page is refused too.
      expect((await createCheckouts(context, at.createBody))[0]).toMatchObject({ http: 409 })

      await page.goto(results.find((r) => r.http === 200)!.checkoutUrl!)
      const checkout = await driver.onCheckout(page)
      await driver.pay(page, { returns: false })
      expect(await driver.deliver(refs[0]!, 'paid')).toEqual([200])
      await assertSettled({
        kind: 'tab',
        id: at.tabId,
        rounds: at.rounds,
        paid: { venueAmount: at.venueAmount, fee: at.fee, paymentRef: refs[0]!, providerAmount: checkout.amount, refPrefix: driver.refPrefix },
      })
    })
  })
}
