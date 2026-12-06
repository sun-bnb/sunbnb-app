import type { BrowserContext, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite, type SeatHandle, type SiteHandle } from '../../support/seed'
import { bookAnonymousPaid, expectPaidTicket, payNowHosted, reservationOfSite } from '../../support/booking'
import { expectProviderCharge } from '../../support/payables'
import { railDriver, railReadiness, type HostedCheckout, type Rail } from '../../support/providers/rail'
import { assertNoOrphans, assertSettled } from '../../support/invariants'
import { isRemote, NO_WEBHOOK_DELIVERY } from '../../support/env'
import { webhook } from '../../support/remote'

/**
 * <rail> / sunbed-web — a paid sunbed booking from /sites/[id] on an online rail: "Pay now" →
 * the rail's checkout create → the provider's hosted page → back.
 *
 * Guest-paid fee (track 035): the provider charges venue price + Sunbnb fee, the platform's cut on
 * the payment is the fee. Settled: the rail's ref, `paymentAmount` = venue amount,
 * `guestServiceFee` = the snapshot, one PARTNER invoice + one B2C PLATFORM invoice to the guest,
 * the seat held, one confirmation email.
 *
 * Three ways the payment gets confirmed — each must settle the booking on its own:
 *   1. return + webhook  (the normal case; the webhook lands after the return already confirmed),
 *   2. webhook only      (the guest pays and never comes back),
 *   3. return only       (no webhook is ever delivered: Viva's return route confirms; on Mollie
 *                         the return page's status poll does).
 */

const PRICE = 10
const FEE = 0.49

export function sunbedWebSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  async function seedPaid(): Promise<{ site: SiteHandle; seats: SeatHandle[] }> {
    const site = await seedSite({ provider: driver.partner, paid: true, price: PRICE, fee: FEE })
    return { site, seats: await seedSeats(site, 1) }
  }

  /** Book anonymously and get as far as the hosted page. */
  async function bookToCheckout(page: Page, context: BrowserContext, site: SiteHandle, email: string) {
    const anonId = await withAnonId(context)
    const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
    await payNowHosted(page, site, venueAmount, site.fee)
    const checkout = await driver.onCheckout(page)
    const reservation = await reservationOfSite(site.id)
    expect(reservation.anonId).toBe(anonId)
    expect(reservation.status, 'the booking waits for the provider').toBe('processing')
    expect(reservation.paymentRef, 'the ref is the provider payment').toBe(checkout.paymentRef)
    expect(reservation.paymentRef, 'the ref names the rail').toMatch(driver.refPattern)
    expect(reservation.guestServiceFee, 'the fee is snapshotted with the ref').toBe(FEE)
    return { anonId, reservation, checkout }
  }

  async function settled(site: SiteHandle, seats: SeatHandle[], id: string, checkout: HostedCheckout, email: string) {
    await assertSettled({
      kind: 'reservation',
      id,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
      guestEmail: email,
      seatIds: seats.map((s) => s.id),
    })
    await assertNoOrphans(site.id)
  }

  test(`guest pays on the ${driver.label} page and returns: ticket, then the webhook changes nothing @critical`, async ({
    page,
    context,
    pageErrors,
  }) => {
    const { site, seats } = await seedPaid()
    const email = guestEmail(rail)
    const { reservation, checkout } = await bookToCheckout(page, context, site, email)
    expectProviderCharge(checkout, PRICE, FEE)

    await driver.pay(page)
    await expectPaidTicket(page, site, reservation.id, PRICE)
    await settled(site, seats, reservation.id, checkout, email)
    if (driver.read) {
      const provider = await driver.read(checkout.paymentRef)
      expect(provider.state, 'the provider says paid').toBe('paid')
      if (provider.platformFee !== undefined) {
        expect(Math.round(provider.platformFee * 100), 'the platform fee on the provider payment = the guest fee (cents)').toBe(
          Math.round(FEE * 100),
        )
      }
    }

    // The webhook arrives after the return already confirmed: a no-op. (On the test environment the
    // REAL provider's webhook is the one that arrives; we wait out its grace period.)
    await webhook(driver, checkout.paymentRef, 'paid')
    await settled(site, seats, reservation.id, checkout, email)
    expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
  })

  test('webhook only: the guest pays and never comes back', async ({ page, context }) => {
    const { site, seats } = await seedPaid()
    const email = guestEmail(`${rail}-wh`)
    const { anonId, reservation, checkout } = await bookToCheckout(page, context, site, email)

    // The guest pays, but the browser never comes back (tab closed / connection lost).
    await driver.pay(page, { returns: false })
    // Local only: the suite owns the webhook, so "nothing confirmed yet" is deterministic. On the
    // test environment the real webhook may land at any moment.
    if (!isRemote()) {
      await page.waitForTimeout(1_500)
      const waiting = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })
      expect(waiting.status, 'paid at the provider, nothing confirmed yet').toBe('processing')
      expect(await prisma.invoice.count({ where: { reservationId: reservation.id } })).toBe(0)
    }

    // The provider's "paid" event is the only confirmation.
    await webhook(driver, checkout.paymentRef, 'paid')
    await settled(site, seats, reservation.id, checkout, email)

    // Later the guest opens the ticket from another tab.
    await page.goto(`/reservations/${reservation.id}?anonId=${anonId}`)
    await expectPaidTicket(page, site, reservation.id, PRICE)
  })

  test('return only: no webhook is ever delivered', async ({ page, context }) => {
    test.skip(isRemote(), `cannot be isolated: ${NO_WEBHOOK_DELIVERY} (the real webhook always arrives; the return-page path is already covered by the first test)`)
    const { site, seats } = await seedPaid()
    const email = guestEmail(`${rail}-ret`)
    const { reservation, checkout } = await bookToCheckout(page, context, site, email)

    await driver.pay(page)
    await expectPaidTicket(page, site, reservation.id, PRICE)
    await settled(site, seats, reservation.id, checkout, email)
  })
}
