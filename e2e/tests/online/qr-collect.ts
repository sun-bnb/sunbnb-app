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
import { assertCollectRolledBack, assertNoOrphans, assertSettled } from '../../support/invariants'
import { webhook } from '../../support/remote'
import { openManage, tapSeat } from '../../support/manage'

/**
 * <rail> / qr-collect — staff "collect by QR" of a CASH WALK-IN on the venue's EFFECTIVE provider
 * (founder decision 2026-12-08: no longer Mollie-only): the staff phone starts the collect
 * (`collectReservationPayment` / `collectRentalPayment` over the manage RPC), the guest pays the
 * hosted checkout on their own phone, the staff modal polls `getCollectStatus` /
 * `getRentalCollectStatus`.
 *
 *   paid                     -> complete, PARTNER + GUEST fee invoice (+ Stripe processing PLATFORM
 *                               invoice), no till entry
 *   failed / expired         -> SUNBED: the seat is exactly as before the payment (founder 2026-12-17): the
 *                               card walk-in row is deleted, the seat is publicly bookable, no invoice, no
 *                               till entry, the attempt closed `failed`; a new walk-in can be collected.
 *                               RENTAL (unchanged): back to an unsettled cash walk-in, the item kept.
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
  poll: () => Promise<{ status: string; paymentStatus?: CollectPaymentStatus; rolledBack?: boolean }>,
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

  /** A site on this rail, one seat, a staff access key and a CARD walk-in on the seat (rollback-marked, to be collected). */
  async function sunbedWalkIn(label: string) {
    const site = await seedSite({ provider: driver.partner, paid: true, price: PRICE, fee: FEE, label })
    const [bed] = await seedSeats(site, 1)
    const key = (await seedManageToken(PARTNERS[driver.partner])).id
    const reservationId = await createWalkIn(site.id, bed!.id, key)
    const walkIn = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(walkIn.status, 'an unpaid walk-in to start with').toBe('paid-in-cash')
    expect(walkIn.collectRollback, 'a card walk-in on a paid site carries the rollback marker').toMatchObject({ mode: 'delete' })
    return { site, bed: bed!, key, reservationId, from: walkIn.from, to: walkIn.to }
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

  /** The seat is as it was before the payment; the dead attempt is closed with `attemptStatus`. */
  async function expectRolledBack(
    w: { site: { id: string }; bed: { id: string }; reservationId: string; from: Date; to: Date },
    oldRef: string,
    attemptStatus: 'failed' | 'abandoned',
  ) {
    await assertCollectRolledBack({ siteId: w.site.id, reservationId: w.reservationId, seatIds: [w.bed.id], from: w.from, to: w.to })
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

  test(`walk-in sunbed: ${driver.failLabel} -> the seat is free again (no walk-in row), and a new walk-in can be collected`, async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const w = await sunbedWalkIn('CollectFail')
    const { site, bed, key, reservationId } = w

    const first = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, first)
    await driver.fail(page, { returns: false })

    // The provider says the payment is dead: the staff poll rolls the walk-in back.
    const polled = await getCollectStatus(site.id, reservationId, key)
    expect(polled, 'the first poll after the failure').toMatchObject({ status: 'ok' })
    if (polled.paymentStatus === 'processing') {
      expect(await pollResolved(() => getCollectStatus(site.id, reservationId, key), 'the collect poll')).toBe('failed')
    } else {
      expect(polled.paymentStatus).toBe('failed')
    }
    expect(await getCollectStatus(site.id, reservationId, key), 'a later poll of the vanished row').toMatchObject({
      status: 'ok',
      paymentStatus: 'failed',
      rolledBack: true,
    })
    await expectRolledBack(w, first, 'failed')

    // The seat is bookable again: a NEW card walk-in on it is collected and pays.
    const reservationId2 = await createWalkIn(site.id, bed.id, key)
    expect(reservationId2, 'a new walk-in, not the deleted one').not.toBe(reservationId)
    const second = await expectStarted(await collectByQr(site.id, reservationId2, key), reservationId2)
    expect(second, 'a new payment, not the dead one').not.toBe(first)
    await driver.open(page, second)
    await driver.pay(page, { returns: false })
    expect(await pollResolved(() => getCollectStatus(site.id, reservationId2, key), 'the second collect poll')).toBe('complete')

    // A late failure event of the DEAD attempt cannot touch the payment that settled.
    expect(await driver.deliver(first, 'failed')).toEqual([200])
    const provider = await driver.read?.(second)
    await assertSettled({
      kind: 'reservation',
      id: reservationId2,
      paid: { venueAmount: PRICE, fee: FEE, paymentRef: second, providerAmount: provider?.amount, refPrefix: driver.refPrefix },
      guestEmail: null,
      seatIds: [bed.id],
    })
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

  test('staff abandons the sunbed collect before the guest pays: the seat is free again, provider checkout closed where the rail can', async ({
    page,
  }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const w = await sunbedWalkIn('CollectAbandon')
    const { site, key, reservationId } = w

    const ref = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, ref)

    const abandoned = await cancelCollection(site.id, reservationId, key)
    expect(abandoned, `cancelCollection: ${JSON.stringify(abandoned)}`).toMatchObject({ status: 'ok', paymentStatus: 'rolled-back' })
    await expectRolledBack(w, ref, 'abandoned')

    if (!driver.openCheckoutSurvivesCleanup) {
      // The product closes the provider checkout (Stripe expires the session).
      expect((await driver.read?.(ref))?.state, 'the provider checkout is closed').toBe('failed')
    }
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

  test('the guest pays the abandoned collect anyway: impossible, or refunded in full; the seat stays free', async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const w = await sunbedWalkIn('CollectLate')
    const { site, key, reservationId } = w

    const ref = await expectStarted(await collectByQr(site.id, reservationId, key), reservationId)
    await driver.open(page, ref)
    expect(await cancelCollection(site.id, reservationId, key)).toMatchObject({ status: 'ok', paymentStatus: 'rolled-back' })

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

    // Either way the seat stays as it was before the payment: no walk-in row, no sale.
    await assertCollectRolledBack({ siteId: site.id, reservationId, seatIds: [w.bed.id], from: w.from, to: w.to })
    expect(await prisma.invoice.count({ where: { paymentRef: ref, creditsInvoiceId: null, issuerType: 'PARTNER' } }), 'no sale invoice for a payment that was refunded / never made').toBe(0)
    await assertNoOrphans(site.id)
  })

  /**
   * Browser, staff phone: Card (QR) on a seat opens the collect modal; the GUEST's hosted payment
   * ends WITHOUT money; the modal closes by itself and the seat shows its previous view with the red
   * "Payment didn't go through" in place of the grey "how are they paying?" line.
   */
  async function failedUiCollect(page: import('@playwright/test').Page) {
    const site = await seedSite({ provider: driver.partner, paid: true, price: PRICE, fee: FEE, label: 'UiFail' })
    const [bed] = await seedSeats(site, 1)
    const key = (await seedManageToken(PARTNERS[driver.partner])).id

    await openManage(page, site.id, key, bed!.id)
    const card = page.getByRole('button', { name: 'Card (QR)', exact: true })
    await tapSeat(page, bed!.id, card)
    await card.click()
    await expect(page.getByText('💳 Collect payment')).toBeVisible({ timeout: 30_000 })

    // The guest side: the checkout the QR points at.
    await expect
      .poll(async () => (await prisma.reservation.findFirst({ where: { siteId: site.id, paymentRef: { not: null } } }))?.paymentRef ?? null, {
        message: 'the collect started a checkout',
        timeout: 30_000,
      })
      .toMatch(driver.refPattern)
    const row = await prisma.reservation.findFirstOrThrow({ where: { siteId: site.id, paymentRef: { not: null } } })
    const guest = await page.context().newPage()
    await driver.open(guest, row.paymentRef!)
    await driver.fail(guest, { returns: false })
    await guest.close()

    // The staff modal notices (poll), rolls back and hands back to the seat.
    await expect(page.getByRole('alert').filter({ hasText: "Payment didn't go through" })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText('💳 Collect payment')).toHaveCount(0)
    await expect(page.getByText('Walk-in — how are they paying?'), 'the grey line is replaced by the message').toHaveCount(0)
    await assertCollectRolledBack({
      siteId: site.id,
      reservationId: row.id,
      seatIds: [bed!.id],
      from: row.from,
      to: row.to,
    })
    return { site, bed: bed! }
  }

  test(`staff UI: a failed QR collect on a free seat shows "Payment didn't go through" and the seat is free (${driver.label})`, async ({ page }) => {
    test.skip(isRemote(), REMOTE_FAILURES)
    const { site } = await failedUiCollect(page)
    // Previous view: the Cash / Card chooser is offered again.
    await expect(page.getByRole('button', { name: 'Cash', exact: true })).toBeVisible()
    await assertNoOrphans(site.id)
  })
}
