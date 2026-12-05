import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedSeats, seedSite, seedVivaTerminal } from '../../support/seed'
import { openManage, tapSeat } from '../../support/manage'
import {
  cancelCollection,
  collectByCard,
  createWalkIn,
  getCollectStatus,
  pollCollect,
  refundReservation,
} from '../../support/providers/terminal'
import { assertNoOrphans, assertSettled, publicAvailability } from '../../support/invariants'

/**
 * card-present / viva-terminal — a walk-in pays by card on the venue's Viva Cloud Terminal (the
 * in-repo stub), driven the way the floor app drives it: `POST /api/manage/rpc`
 * collectReservationPayment({ method: 'card', terminalId }) → getCollectStatus (poll) →
 * cancelCollection; plus one pass through the manage grid's collect modal.
 *
 * Card at the venue follows the guest-fee model (track 035 D3): the terminal charges venue price
 * + the Sunbnb fee, the fee rides as the Viva ISV amount, and the booking settles like an online
 * one — `viva_<sessionId>` ref, `paymentAmount` = venue amount, the fee snapshot, one PARTNER
 * invoice (venue) + one B2C PLATFORM invoice to the guest (fee), no till entry.
 *
 * Stub outcomes (packages/data/src/viva/stub-client.ts): a sale auto-approves
 * `VIVA_STUB_RESOLVE_AFTER_MS` after it was created; a guest total whose cents end in 13 declines
 * at once; ending in 14 never resolves (pending until aborted). The seed price picks the outcome.
 *
 * Seed facts: the partner needs `vivaMerchantId` (collect.start) and a plan that allows
 * card-present charges; a `VivaTerminal` row bound to the site; a fee > 0 is not required here
 * (the terminal accepts a zero ISV fee) but is seeded so the fee model is exercised.
 */

const FEE = 0.49
const APPROVE_PRICE = 10 // guest total 10.49
const DECLINE_PRICE = 9.64 // guest total 10.13 → the stub declines
const HANG_PRICE = 9.65 // guest total 10.14 → the stub never resolves

async function seedFloor(price: number) {
  const site = await seedSite({ provider: 'viva', paid: true, price, fee: FEE, label: 'Terminal' })
  const [bed] = await seedSeats(site, 1)
  const terminal = await seedVivaTerminal(site)
  const token = await seedManageToken(PARTNERS.viva)
  return { site, bed: bed!, terminal, key: token.id }
}

/** The walk-in is back to an UNSETTLED cash walk-in: no ref, no fee, no invoice, the bed kept. */
async function assertRevertedToCash(reservationId: string, seatId: string): Promise<void> {
  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { invoices: true, tillEntries: true, items: { select: { id: true } } },
  })
  expect(r.status, 'reverted to the cash walk-in').toBe('paid-in-cash')
  expect(r.operationalStatus).toBe('walked-in')
  expect(r.paymentRef, 'the card ref is cleared').toBeNull()
  expect(r.guestServiceFee, 'the fee snapshot is cleared').toBeNull()
  expect(r.invoices.length, 'no invoice').toBe(0)
  expect(r.tillEntries.length, 'unsettled: no till entry').toBe(0)
  expect(r.items.map((i) => i.id), 'the guest keeps the bed').toEqual([seatId])
  const availability = await publicAvailability(r.siteId, r.from, r.to)
  expect(availability.find((a) => a.itemId === seatId)?.available, 'the bed stays taken').toBe(false)
}

test('approved on the terminal: collected, viva_ ref, PARTNER + GUEST invoices @critical', async () => {
  const { site, bed, terminal, key } = await seedFloor(APPROVE_PRICE)
  const reservationId = await createWalkIn(site.id, bed.id, key)

  const started = await collectByCard(site.id, reservationId, key, terminal.terminalId)
  expect(started, `collectReservationPayment: ${JSON.stringify(started)}`).toMatchObject({
    status: 'ok',
    card: true,
    amount: APPROVE_PRICE,
    guestServiceFee: FEE,
    guestTotal: APPROVE_PRICE + FEE,
  })
  const collecting = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
  expect(collecting.status).toBe('processing')
  expect(collecting.paymentRef).toMatch(/^viva_[0-9a-f-]{36}$/)
  expect(collecting.guestServiceFee).toBe(FEE)

  // The terminal has not resolved yet; then the stub approves after its delay.
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('processing')
  await pollCollect(site.id, reservationId, key, 'complete')

  const settled = {
    kind: 'reservation' as const,
    id: reservationId,
    paid: { venueAmount: APPROVE_PRICE, fee: FEE, paymentRef: collecting.paymentRef!, refPrefix: 'viva_' },
    guestEmail: null,
    seatIds: [bed.id],
  }
  await assertSettled(settled)
  expect(await prisma.tillEntry.count({ where: { reservationId } }), 'a card collect never touches the till').toBe(0)

  // More polls and a late cancel are no-ops on a collected payment.
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('complete')
  expect(await cancelCollection(site.id, reservationId, key, terminal.terminalId)).toMatchObject({
    status: 'ok',
    paymentStatus: 'complete',
  })
  await assertSettled(settled)
  await assertNoOrphans(site.id)
})

test('declined on the terminal (magic amount …13): back to unsettled cash, no invoice', async () => {
  const { site, bed, terminal, key } = await seedFloor(DECLINE_PRICE)
  const reservationId = await createWalkIn(site.id, bed.id, key)

  const started = await collectByCard(site.id, reservationId, key, terminal.terminalId)
  expect(started, `collectReservationPayment: ${JSON.stringify(started)}`).toMatchObject({
    status: 'ok',
    card: true,
    guestTotal: 10.13,
  })
  expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })).status).toBe('processing')

  // The first poll sees the decline and reverts (machine `pay.fail`); later polls read `cash`.
  expect(await getCollectStatus(site.id, reservationId, key)).toMatchObject({ status: 'ok', paymentStatus: 'failed' })
  await assertRevertedToCash(reservationId, bed.id)
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('cash')

  // Staff can try again on the same walk-in (it declines again: the amount is the same).
  const again = await collectByCard(site.id, reservationId, key, terminal.terminalId)
  expect(again, `second collect: ${JSON.stringify(again)}`).toMatchObject({ status: 'ok', card: true })
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('failed')
  await assertRevertedToCash(reservationId, bed.id)
})

test('terminal never resolves (magic amount …14): cancelCollection aborts and reverts to cash', async () => {
  const { site, bed, terminal, key } = await seedFloor(HANG_PRICE)
  const reservationId = await createWalkIn(site.id, bed.id, key)

  const started = await collectByCard(site.id, reservationId, key, terminal.terminalId)
  expect(started, `collectReservationPayment: ${JSON.stringify(started)}`).toMatchObject({
    status: 'ok',
    card: true,
    guestTotal: 10.14,
  })

  // Well past the stub's approve delay the session is still pending.
  await new Promise((resolve) => setTimeout(resolve, 3_500))
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('processing')
  const stuck = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
  expect(stuck.status).toBe('processing')
  expect(stuck.paymentRef).toMatch(/^viva_/)

  // Staff close the modal: the session is aborted before a card was read → cash.
  expect(await cancelCollection(site.id, reservationId, key, terminal.terminalId)).toMatchObject({
    status: 'ok',
    paymentStatus: 'cash',
  })
  await assertRevertedToCash(reservationId, bed.id)
  expect((await getCollectStatus(site.id, reservationId, key)).paymentStatus).toBe('cash')
})

test('collect is refused for a terminal that is not registered to the site', async () => {
  const { site, bed, key } = await seedFloor(APPROVE_PRICE)
  const other = await seedFloor(APPROVE_PRICE)
  const reservationId = await createWalkIn(site.id, bed.id, key)

  const res = await collectByCard(site.id, reservationId, key, other.terminal.terminalId)
  expect(res).toMatchObject({ status: 'error', errors: ['Viva terminal not found for this site'] })
  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
  expect(r.status, 'nothing was started').toBe('paid-in-cash')
  expect(r.paymentRef).toBeNull()
})

test('partner refunds a terminal payment from the manage floor', async () => {
  // EXPECTED FAILURE — the "partner refundReservation passes no reservationId" gap of the track
  // (failure test F21, fix M8). `refundReservation`
  // (apps/partner/app/sites/[id]/manage/actions.ts:1739) calls
  // `issueReservationRefund(reservation.paymentRef, partnerAccountId)` with no `ctx`, and the
  // `viva-terminal` branch of `dispatchRefund` (packages/data/src/refund.ts:81-83) requires
  // `ctx.reservationId`. Observed: `{ status: 'error', errors: ['reservationId required for a
  // Viva refund'] }` for EVERY terminal payment — a card sale taken on the terminal cannot be
  // refunded from the app. Expected: ok, `refundedAt` stamped, the fee credited to the guest.
  // (The marker is conditional on that exact error, so any OTHER failure shows up red.)
  const { site, bed, terminal, key } = await seedFloor(APPROVE_PRICE)
  const reservationId = await createWalkIn(site.id, bed.id, key)
  expect(await collectByCard(site.id, reservationId, key, terminal.terminalId)).toMatchObject({ status: 'ok' })
  await pollCollect(site.id, reservationId, key, 'complete')

  const refund = await refundReservation(site.id, bed.id, key)
  test.fail(refund.errors?.[0] === 'reservationId required for a Viva refund', 'F21: refundReservation passes no reservationId')
  expect(refund, `refundReservation: ${JSON.stringify(refund)}`).toMatchObject({ status: 'ok' })
  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { invoices: true } })
  expect(r.refundedAt, 'the refund is stamped').not.toBeNull()
  const guestCredit = r.invoices.filter(
    (i) => i.creditsInvoiceId !== null && i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST',
  )
  expect(guestCredit.length, 'the fee is credited to the guest').toBe(1)
})

test('manage grid: walk-in → Card → "Tap card" on the terminal → Paid @critical', async ({ page, pageErrors }) => {
  const { site, bed, terminal, key } = await seedFloor(APPROVE_PRICE)

  await openManage(page, site.id, key, bed.id)
  await tapSeat(page, bed.id, page.getByText('Walk-in — how are they paying?'))
  await page.getByRole('button', { name: 'Card (QR)', exact: true }).click()

  // With a terminal registered the modal asks how the guest pays.
  await expect(page.getByRole('heading', { name: '💳 Collect payment' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('How is the guest paying?')).toBeVisible()
  await page.getByRole('button', { name: /Tap card/ }).click()

  // The modal names what the GUEST pays (venue + fee) and which device to tap.
  await expect(page.getByText(`Tap the card on ${terminal.label}`)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(`€${(APPROVE_PRICE + FEE).toFixed(2)}`, { exact: true })).toBeVisible()
  await expect(page.getByText(`Includes Sunbnb service fee €${FEE.toFixed(2)}`)).toBeVisible()

  const done = page.getByRole('button', { name: 'Done', exact: true })
  await expect(done).toBeVisible({ timeout: 60_000 })
  await done.click()

  const reservation = await prisma.reservation.findFirstOrThrow({ where: { siteId: site.id } })
  expect(reservation.operationalStatus).toBe('walked-in')
  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: APPROVE_PRICE, fee: FEE, refPrefix: 'viva_' },
    guestEmail: null,
    seatIds: [bed.id],
  })
  await assertNoOrphans(site.id)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
