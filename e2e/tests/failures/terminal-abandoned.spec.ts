import { test, expect } from '../../fixtures'
import { backdate, runCollectReconcile } from '../../support/cron'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedManageToken, seedSeats, seedSite, seedVivaTerminal } from '../../support/seed'
import { collectByCard, createWalkIn } from '../../support/providers/terminal'
import { assertNoOrphans, assertSettled, publicAvailability } from '../../support/invariants'

/**
 * failures / terminal-abandoned — track 036 F6 (gap G4, fix M6).
 *
 * A Viva Cloud Terminal sale has NO webhook and is excluded from the user app's reconcile
 * (`isSweepable`, apps/user/app/api/reconcile/route.ts:65 — and the terminal stub's sessions live
 * in the partner process anyway). The only thing that ever confirms it is the staff device
 * polling `getCollectStatus`. If the staff phone dies, loses signal or is put away after the card
 * was tapped, the guest HAS PAID and the walk-in stays `processing` for ever: no invoices, the
 * collect modal is the only way back.
 *
 * Expected (M6): a recovery sweep on the PARTNER app finishes it —
 *   `GET /api/cron/collect-reconcile` (`Bearer CRON_SECRET`, optional `?siteId=`), every 5 min,
 *   same path as the staff poll (`getCollectStatus` → `reverifyAndFinalizeReservation`) for
 *   `processing` reservations with a `viva_` / `stripe_pi_` ref last touched > 2 minutes ago.
 * It must act only on a DECIDED provider outcome: approved → collected; declined → back to the
 * unsettled cash walk-in; still unknown → left alone.
 */

const FEE = 0.49
const APPROVE_PRICE = 10 // guest total 10.49 → the stub approves after VIVA_STUB_RESOLVE_AFTER_MS (2 s)
const HANG_PRICE = 9.65 // guest total 10.14 → the stub never resolves

async function startCollectAndWalkAway(price: number) {
  const site = await seedSite({ provider: 'viva', paid: true, price, fee: FEE, label: 'Terminal' })
  const [bed] = await seedSeats(site, 1)
  const terminal = await seedVivaTerminal(site)
  const key = (await seedManageToken(PARTNERS.viva)).id
  const reservationId = await createWalkIn(site.id, bed!.id, key)
  const started = await collectByCard(site.id, reservationId, key, terminal.terminalId)
  expect(started, `collectReservationPayment: ${JSON.stringify(started)}`).toMatchObject({ status: 'ok', card: true })
  const collecting = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
  expect(collecting.status).toBe('processing')
  expect(collecting.paymentRef).toMatch(/^viva_[0-9a-f-]{36}$/)

  // Staff never poll. The card is tapped (the stub resolves), minutes pass.
  await new Promise((resolve) => setTimeout(resolve, 3_500))
  backdate('Reservation', reservationId, { updatedAt: true }, 3)
  const untouched = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, include: { invoices: true } })
  expect(untouched.status, 'nothing confirms a terminal sale without the staff poll').toBe('processing')
  expect(untouched.invoices.length).toBe(0)
  return { site, bed: bed!, reservationId, ref: collecting.paymentRef! }
}

test('terminal approved, staff never poll: the recovery sweep collects the payment @critical', async () => {
  const { site, bed, reservationId, ref } = await startCollectAndWalkAway(APPROVE_PRICE)

  const sweep = await runCollectReconcile(site.id)
  console.log(`[F6] collect-reconcile → HTTP ${sweep.httpStatus} ${JSON.stringify(sweep.body)}`)

  // GAP G4 (F6; fix M6). There is no card-present sweep: `/api/cron/collect-reconcile` does not
  // exist on the partner app (HTTP 404), apps/partner/vercel.json schedules nothing for it, and
  // the user-app reconcile skips `viva_` refs (apps/user/app/api/reconcile/route.ts:65). Observed
  // 2026-12-05: the terminal approved 10.49 EUR; minutes later the reservation is still
  // `processing` with its `viva_` ref and no invoice — until someone opens the collect modal.
  // (Conditional on exactly the missing route, so a sweep that exists but fails shows up red.)
  test.fail(sweep.httpStatus === 404, 'F6/G4: no card-present recovery sweep (GET /api/cron/collect-reconcile → 404)')
  expect(sweep.httpStatus, 'the recovery sweep exists and ran').toBe(200)

  await assertSettled({
    kind: 'reservation',
    id: reservationId,
    paid: { venueAmount: APPROVE_PRICE, fee: FEE, paymentRef: ref, refPrefix: 'viva_' },
    guestEmail: null,
    seatIds: [bed.id],
  })
  expect(await prisma.tillEntry.count({ where: { reservationId } }), 'a card collect never touches the till').toBe(0)
  await assertNoOrphans(site.id)

  // Idempotent: a second pass changes nothing.
  expect((await runCollectReconcile(site.id)).httpStatus).toBe(200)
  await assertSettled({
    kind: 'reservation',
    id: reservationId,
    paid: { venueAmount: APPROVE_PRICE, fee: FEE, paymentRef: ref, refPrefix: 'viva_' },
    guestEmail: null,
    seatIds: [bed.id],
  })
})

test('terminal outcome unknown (never resolves): the sweep neither completes nor reverts the walk-in', async () => {
  const { site, bed, reservationId, ref } = await startCollectAndWalkAway(HANG_PRICE)

  const sweep = await runCollectReconcile(site.id)
  // Same missing route as above (G4 / M6): until it exists this assertion cannot be made.
  test.fail(sweep.httpStatus === 404, 'F6/G4: no card-present recovery sweep (GET /api/cron/collect-reconcile → 404)')
  expect(sweep.httpStatus, 'the recovery sweep exists and ran').toBe(200)

  // The card may still be read: the sale stays in flight, the ref is kept, the bed is kept.
  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { invoices: true, items: { select: { id: true } } },
  })
  expect(r.status, 'an undecided sale is left in flight').toBe('processing')
  expect(r.paymentRef, 'the ref is kept so the sale stays recoverable').toBe(ref)
  expect(r.invoices.length, 'nothing is invoiced on an unknown outcome').toBe(0)
  expect(r.items.map((i) => i.id), 'the guest keeps the bed').toEqual([bed.id])
  const availability = await publicAvailability(site.id, r.from, r.to)
  expect(availability.find((a) => a.itemId === bed.id)?.available, 'the bed stays taken').toBe(false)
})
