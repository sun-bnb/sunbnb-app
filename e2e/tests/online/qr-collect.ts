import { test, expect } from '../../fixtures'
import { isRemote } from '../../support/env'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedRentalItems, seedSeats, seedSite } from '../../support/seed'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import {
  cancelCollection,
  cancelRentalCollection,
  collectByQr,
  collectRentalByQr,
  createWalkIn,
  createWalkInRentalCash,
  getCollectStatus,
  getRentalCollectStatus,
  type CollectPaymentStatus,
  type QrCollectStarted,
} from '../../support/providers/terminal'
import { assertNoOrphans, assertSettled } from '../../support/invariants'
import { webhook } from '../../support/remote'

/**
 * <rail> / qr-collect — staff "collect by QR" of a CASH WALK-IN on the venue's EFFECTIVE provider
 * (founder decision 2026-12-08: no longer Mollie-only): the staff phone starts the collect
 * (`collectReservationPayment` / `collectRentalPayment` over the manage RPC), the guest pays the
 * hosted checkout on their own phone, the staff modal polls `getCollectStatus` /
 * `getRentalCollectStatus`.
 *
 *   paid                     -> complete, PARTNER + GUEST fee invoice (+ Stripe processing PLATFORM
 *                               invoice), no till entry
 *   failed / expired         -> back to an UNSETTLED cash walk-in (never `payment_failed`; the bed /
 *                               item is kept), ref and fee snapshot cleared, attempt `failed`, and
 *                               the walk-in can be collected again
 *   staff abandons           -> same, attempt `abandoned`, and the provider checkout is closed where
 *                               the rail can (Stripe expires the session; a hosted Mollie payment
 *                               cannot be canceled by API)
 *
 * The test is the staff phone (RPC) plus the guest's hosted page (driver); the paid events reach
 * the product the way they do in life: the staff poll re-verifies with the provider (the guest's
 * redirect back is dropped), then the webhook arrives late and changes nothing.
 */

const PRICE = 10
const FEE = 0.49
const RENTAL_PRICE = 8
const RENTAL_FEE = 0.6

const REMOTE_FAILURES =
  'failure path: the test environment runs happy paths + refunds only (and the suite cannot deliver the provider failed event there)'

/** Poll the collect status (as the modal does) until it is no longer `processing`; returns what it settled on. */
async function pollResolved(
  poll: () => Promise<{ status: string; paymentStatus?: CollectPaymentStatus }>,
  what: string,
  timeout = 60_000,
): Promise<CollectPaymentStatus> {
  const seen: string[] = []
  let last: CollectPaymentStatus = 'processing'
  await expect
    .poll(
      async () => {
        const res = await poll()
        expect(res.status, `${what}: ${JSON.stringify(res)}`).toBe('ok')
        last = res.paymentStatus!
        seen.push(last)
        return last
      },
      { message: `${what} leaves "processing" (saw: ${seen.join(', ')})`, timeout, intervals: [500, 1_000, 2_000] },
    )
    .not.toBe('processing')
  return last
}

export function qrCollectSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  /** A site on this rail, one seat, a staff access key and an UNSETTLED cash walk-in on the seat. */
  async function sunbedWalkIn(label: string) {
    const site = await seedSite({ provider: driver.partner, paid: true, price: PRICE, fee: FEE, label })
    const [bed] = await seedSeats(site, 1)
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const reservationId = await createWalkIn(site.id, bed!.id, key)
    const walkIn = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(walkIn.status, 'an unsettled cash walk-in to start with').toBe('paid-in-cash')
    return { site, bed: bed!, key, reservationId }
  }

  /** The collect answers a hosted checkout on THIS rail, bound to the walk-in; returns its ref. */
  async function expectStarted(started: QrCollectStarted, reservationId: string): Promise<string> {
    expect(started, `collect start: ${JSON.stringify(started)}`).toMatchObject({ status: 'ok' })
    expect(started.checkoutUrl, 'a hosted checkout url').toBeTruthy()
    expect(started.amount, 'the amount is the venue price from the DB').toBe(PRICE)
    expect(started.guestServiceFee, 'the guest fee snapshot').toBe(FEE)
    expect(Math.round((started.guestTotal ?? 0) * 100), 'the guest pays venue + fee').toBe(Math.round((PRICE + FEE) * 100))
    const ref = driver.refOfCheckoutUrl(started.checkoutUrl!)
    expect(ref).toMatch(driver.refPattern)
    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(row.status, 'collecting').toBe('processing')
    expect(row.paymentRef, `the ref is on the walk-in, on the ${driver.label} rail`).toBe(ref)
    expect(row.paymentRef!.startsWith(driver.refPrefix)).toBe(true)
    return ref
  }

  async function expectBackToCash(reservationId: string, oldRef: string, attemptStatus: 'failed' | 'abandoned') {
    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(row.status, 'an unsettled cash walk-in again (never payment_failed)').toBe('paid-in-cash')
    expect(row.operationalStatus, 'the walk-in stays').toBe('walked-in')
    expect(row.paymentRef, 'the dead ref is cleared').toBeNull()
    expect(row.guestServiceFee, 'the fee snapshot is cleared').toBeNull()
    expect(await prisma.invoice.count({ where: { reservationId } }), 'no invoice for money that never came').toBe(0)
    const attempt = await prisma.paymentAttempt.findUnique({ where: { ref: oldRef } })
    expect(attempt?.collect, 'the attempt is a staff collect').toBe(true)
    expect(attempt?.status, `the attempt of the dead ref is ${attemptStatus}`).toBe(attemptStatus)
  }

  test(`walk-in sunbed collected by QR is paid on the ${driver.label} page and settles @critical`, async ({ page }) => {
    const { site, bed, key, reservationId } = await sunbedWalkIn('Collect')

    const ref = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, ref)
    await driver.pay(page, { returns: false })

    // The staff phone's poll is what finalises (the guest never came back to the app).
    expect(await pollResolved(() => getCollectStatus(site.id, reservationId, key), 'the collect poll')).toBe('complete')

    const reservation = await prisma.reservation.findUniqueOrThrow({
      where: { id: reservationId },
      include: { tillEntries: true },
    })
    expect(reservation.operationalStatus).toBe('walked-in')
    expect(reservation.userId, 'a walk-in is filed under the site owner').toBe(PARTNERS[driver.partner].userId)
    expect(reservation.tillEntries.length, 'a QR collect never touches the till').toBe(0)

    const provider = await driver.read?.(ref)
    if (provider) expect(provider.state).toBe('paid')
    const settled = {
      kind: 'reservation' as const,
      id: reservationId,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: ref, providerAmount: provider?.amount, refPrefix: driver.refPrefix },
      guestEmail: null,
      seatIds: [bed.id],
    }
    await assertSettled(settled)
    await webhook(driver, ref, 'paid')
    await assertSettled(settled)
    await assertNoOrphans(site.id)
  })

  test(`walk-in rental collected by QR is paid on the ${driver.label} page: guest total with fee, PARTNER + GUEST invoices @critical`, async ({
    page,
  }) => {
    const site = await seedSite({
      provider: driver.partner,
      paid: true,
      price: PRICE,
      features: ['rentals'],
      fees: { 'equipment-rental': RENTAL_FEE },
      label: 'RentalCollect',
    })
    const [kayak] = await seedRentalItems(site, [{ name: 'E2E Kayak', pricePerHour: RENTAL_PRICE, totalQuantity: 2 }])
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const bookingIds = await createWalkInRentalCash(site.id, [kayak!.id], key)
    expect(bookingIds.length).toBe(1)

    const started = await collectRentalByQr(site.id, bookingIds, key)
    expect(started, `rental collect start: ${JSON.stringify(started)}`).toMatchObject({ status: 'ok' })
    expect(started.checkoutUrl, 'a hosted checkout url').toBeTruthy()
    expect(started.amount).toBe(RENTAL_PRICE)
    expect(Math.round((started.guestTotal ?? 0) * 100)).toBe(Math.round((RENTAL_PRICE + RENTAL_FEE) * 100))
    const ref = driver.refOfCheckoutUrl(started.checkoutUrl!)
    expect(ref).toMatch(driver.refPattern)
    const collecting = await prisma.rentalBooking.findUniqueOrThrow({ where: { id: bookingIds[0]! } })
    expect(collecting.status).toBe('processing')
    expect(collecting.paymentRef).toBe(ref)

    await driver.open(page, ref)
    await driver.pay(page, { returns: false })
    expect(await pollResolved(() => getRentalCollectStatus(site.id, bookingIds[0]!, key), 'the rental collect poll')).toBe('complete')

    const provider = await driver.read?.(ref)
    if (provider) expect(provider.state).toBe('paid')
    const group = {
      kind: 'rental-group' as const,
      siteId: site.id,
      bookingIds,
      paid: { venueAmount: RENTAL_PRICE, fee: RENTAL_FEE, paymentRef: ref, providerAmount: provider?.amount, refPrefix: driver.refPrefix },
      guestEmail: null,
    }
    await assertSettled(group)
    await webhook(driver, ref, 'paid')
    await assertSettled(group)
    await assertNoOrphans(site.id)
  })

  test(`walk-in sunbed: ${driver.failLabel} -> unsettled cash walk-in again, and it can be collected again`, async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const { site, bed, key, reservationId } = await sunbedWalkIn('CollectFail')

    const first = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, first)
    await driver.fail(page, { returns: false })

    // The provider says the payment is dead: the staff poll reverts the walk-in.
    expect(await pollResolved(() => getCollectStatus(site.id, reservationId, key), 'the collect poll')).toBe('failed')
    await expectBackToCash(reservationId, first, 'failed')
    expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus, 'a later poll reads the cash walk-in').toBe('cash')

    // Collect again: a NEW attempt on a NEW ref, which pays.
    const second = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    expect(second, 'a new payment, not the dead one').not.toBe(first)
    await driver.open(page, second)
    await driver.pay(page, { returns: false })
    expect(await pollResolved(() => getCollectStatus(site.id, reservationId, key), 'the second collect poll')).toBe('complete')

    // A late failure event of the DEAD attempt cannot touch the payment that settled.
    expect(await driver.deliver(first, 'failed')).toEqual([200])
    const provider = await driver.read?.(second)
    const settled = {
      kind: 'reservation' as const,
      id: reservationId,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: second, providerAmount: provider?.amount, refPrefix: driver.refPrefix },
      guestEmail: null,
      seatIds: [bed.id],
    }
    await assertSettled(settled)
    await assertNoOrphans(site.id)
  })

  test(`walk-in rental: ${driver.failLabel} -> the whole group is a cash walk-in again, and it can be collected again`, async ({
    page,
  }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const site = await seedSite({
      provider: driver.partner,
      paid: true,
      price: PRICE,
      features: ['rentals'],
      fees: { 'equipment-rental': RENTAL_FEE },
      label: 'RentalCollectFail',
    })
    const [kayak, board] = await seedRentalItems(site, [
      { name: 'E2E Kayak', pricePerHour: RENTAL_PRICE, totalQuantity: 2 },
      { name: 'E2E Paddleboard', pricePerHour: 5, totalQuantity: 2 },
    ])
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const bookingIds = await createWalkInRentalCash(site.id, [kayak!.id, board!.id], key)
    expect(bookingIds.length).toBe(2)
    const venueAmount = RENTAL_PRICE + 5

    const started = await collectRentalByQr(site.id, bookingIds, key)
    expect(started, `rental collect start: ${JSON.stringify(started)}`).toMatchObject({ status: 'ok' })
    const first = driver.refOfCheckoutUrl(started.checkoutUrl!)
    await driver.open(page, first)
    await driver.fail(page, { returns: false })

    expect(await pollResolved(() => getRentalCollectStatus(site.id, bookingIds[0]!, key), 'the rental collect poll')).toBe('failed')
    const reverted = await prisma.rentalBooking.findMany({ where: { id: { in: bookingIds } } })
    for (const b of reverted) {
      expect(b.status, `rental ${b.id} is an unsettled cash walk-in again (never payment_failed)`).toBe('paid-in-cash')
      expect(b.paymentRef, 'the dead ref is cleared').toBeNull()
      expect(b.guestServiceFee, 'the fee snapshot is cleared').toBeNull()
    }
    expect(await prisma.invoice.count({ where: { paymentRef: first } }), 'no invoice for money that never came').toBe(0)
    expect((await prisma.paymentAttempt.findUnique({ where: { ref: first } }))?.status).toBe('failed')

    const again = await collectRentalByQr(site.id, bookingIds, key)
    expect(again, `second rental collect: ${JSON.stringify(again)}`).toMatchObject({ status: 'ok' })
    const second = driver.refOfCheckoutUrl(again.checkoutUrl!)
    expect(second).not.toBe(first)
    await driver.open(page, second)
    await driver.pay(page, { returns: false })
    expect(await pollResolved(() => getRentalCollectStatus(site.id, bookingIds[0]!, key), 'the second rental poll')).toBe('complete')

    expect(await driver.deliver(first, 'failed')).toEqual([200])
    const provider = await driver.read?.(second)
    await assertSettled({
      kind: 'rental-group',
      siteId: site.id,
      bookingIds,
      paid: { venueAmount, fee: RENTAL_FEE, paymentRef: second, providerAmount: provider?.amount, refPrefix: driver.refPrefix },
      guestEmail: null,
    })
    await assertNoOrphans(site.id)
  })

  test('staff abandons the sunbed collect before the guest pays: cash walk-in again, provider checkout closed where the rail can', async ({
    page,
  }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const { site, bed, key, reservationId } = await sunbedWalkIn('CollectAbandon')

    const ref = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, ref)

    const abandoned = await cancelCollection(site.id, reservationId, key)
    expect(abandoned, `cancelCollection: ${JSON.stringify(abandoned)}`).toMatchObject({ status: 'ok', paymentStatus: 'cash' })
    await expectBackToCash(reservationId, ref, 'abandoned')
    const kept = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { items: true } })
    expect(kept.items.map((i) => i.id), 'the bed stays with the walk-in').toEqual([bed.id])

    if (!driver.openCheckoutSurvivesCleanup) {
      // The product closes the provider checkout (Stripe expires the session).
      expect((await driver.read?.(ref))?.state, 'the provider checkout is closed').toBe('failed')
    }
    // Abandoning again is a no-op.
    expect(await cancelCollection(site.id, reservationId, key)).toMatchObject({ status: 'ok', paymentStatus: 'cash' })
    await assertNoOrphans(site.id)
  })

  test('staff abandons the rental collect before the guest pays: the whole group is a cash walk-in again', async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const site = await seedSite({
      provider: driver.partner,
      paid: true,
      price: PRICE,
      features: ['rentals'],
      fees: { 'equipment-rental': RENTAL_FEE },
      label: 'RentalCollectAbandon',
    })
    const [kayak] = await seedRentalItems(site, [{ name: 'E2E Kayak', pricePerHour: RENTAL_PRICE, totalQuantity: 2 }])
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const bookingIds = await createWalkInRentalCash(site.id, [kayak!.id], key)

    const started = await collectRentalByQr(site.id, bookingIds, key)
    expect(started, `rental collect start: ${JSON.stringify(started)}`).toMatchObject({ status: 'ok' })
    const ref = driver.refOfCheckoutUrl(started.checkoutUrl!)
    await driver.open(page, ref)

    const abandoned = await cancelRentalCollection(site.id, bookingIds[0]!, key)
    expect(abandoned, `cancelRentalCollection: ${JSON.stringify(abandoned)}`).toMatchObject({ status: 'ok', paymentStatus: 'cash' })
    const row = await prisma.rentalBooking.findUniqueOrThrow({ where: { id: bookingIds[0]! } })
    expect(row.status).toBe('paid-in-cash')
    expect(row.paymentRef).toBeNull()
    expect(row.guestServiceFee).toBeNull()
    expect((await prisma.paymentAttempt.findUnique({ where: { ref } }))?.status).toBe('abandoned')
    expect(await prisma.invoice.count({ where: { paymentRef: ref } })).toBe(0)
    if (!driver.openCheckoutSurvivesCleanup) {
      expect((await driver.read?.(ref))?.state, 'the provider checkout is closed').toBe('failed')
    }
    expect(await cancelRentalCollection(site.id, bookingIds[0]!, key)).toMatchObject({ status: 'ok', paymentStatus: 'cash' })
    await assertNoOrphans(site.id)
  })

  test('the guest pays the abandoned collect anyway: impossible, or refunded in full and the walk-in stays cash', async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const { site, key, reservationId } = await sunbedWalkIn('CollectLate')

    const ref = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, ref)
    expect(await cancelCollection(site.id, reservationId, key)).toMatchObject({ status: 'ok', paymentStatus: 'cash' })

    const paid = await driver.tryPay(page)
    if (!paid) {
      // Stripe: the session was expired by the abandon — the guest cannot pay.
      expect(driver.openCheckoutSurvivesCleanup, 'a rail that cannot close the checkout lets the guest pay').toBe(false)
    } else {
      // Mollie: a hosted payment cannot be canceled by API, so the guest CAN pay. The product must
      // honour the money it cannot book: refund in full (money that can't be honoured is refunded).
      expect(driver.openCheckoutSurvivesCleanup).toBe(true)
      expect(await driver.deliver(ref, 'paid')).toEqual([200])
      await expect
        .poll(async () => (await driver.read!(ref)).refunded, { message: 'the late payment is refunded in full', timeout: 60_000 })
        .toBe(true)
    }

    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(row.status, 'the walk-in stays an unsettled cash walk-in').toBe('paid-in-cash')
    expect(row.paymentRef).toBeNull()
    expect(await prisma.invoice.count({ where: { reservationId } }), 'no payable invoice for a payment that was refunded / never made').toBe(0)
    await assertNoOrphans(site.id)
  })
}
