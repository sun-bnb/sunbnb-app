/**
 * Reservation state-machine MATRIX — real partner actions driven through the
 * signed-off transition table (track 018, P3).
 *
 * Requirements source: @repo/data/reservation-machine (TRANSITIONS — the
 * contract) + `.claude/tracks/018-state-machine-intended.md`.
 *
 * Three cell colors:
 *   GREEN — the action already behaves as the table demands. Plain `it`; the
 *     expected post-state comes from `resolveTransition`, NOT hand-written.
 *   RED — a known divergence (bug ledger B-/D-items). Written with `it.fails`: the
 *     test PASSES while the bug exists and STARTS FAILING the moment a P4
 *     migration fixes the action — forcing the cell to be flipped to green.
 *     Never delete a red cell; flip it.
 *   DEFERRED — events with no cell yet, each with a reason, asserted
 *     exhaustively so a new table event forces a classification here.
 *
 * State is always read via deriveState (the ONE derivation) against the DB.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { cleanDatabase, disconnectDatabase, prisma } from '@/app/test/setup'
import {
  createTestUser,
  createTestPartnerAccount,
  createTestSite,
  createTestInventoryItem,
  createTestReservation,
} from '@/app/test/fixtures'

let mockUserId: string | null = null

vi.mock('@/app/auth', () => ({
  auth: vi.fn(async () => (mockUserId ? { user: { id: mockUserId } } : null)),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  reserveItems,
  unreserveItem,
  settleReservation,
  checkInReservation,
  resumeWalkIn,
  undoDepartWalkIn,
  markDeparted,
  markNoShow,
  holdBeds,
  releaseHold,
  convertHoldToWalkIn,
  splitWalkInSeat,
  cancelCollection,
  getCollectStatus,
  collectReservationPayment,
} from './actions'
import {
  deriveState,
  resolveTransition,
  EVENTS,
  type CompoundState,
  type EventName,
} from '@repo/data/reservation-machine'
import { siteDayKey, siteDayBounds } from '@repo/data/site-day'
import { applyTransition } from '@repo/data/reservation-machine-apply'

// ─── Harness ─────────────────────────────────────────────────────────────────

let user: Awaited<ReturnType<typeof createTestUser>>
let site: Awaited<ReturnType<typeof createTestSite>>

const siteTz = () => ({
  timeZone: site.timeZone,
  latitude: site.locationLat ? parseFloat(site.locationLat) : undefined,
  longitude: site.locationLng ? parseFloat(site.locationLng) : undefined,
})

beforeEach(async () => {
  await cleanDatabase()
  user = await createTestUser()
  await createTestPartnerAccount(user.id)
  site = await createTestSite(user.id, { type: 'paid', price: 10 })
  mockUserId = user.id
})

afterAll(async () => {
  await disconnectDatabase()
})

/** THE derivation, read from the DB — same inputs the machine interpreter uses. */
async function stateOf(reservationId: string): Promise<CompoundState | null> {
  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { tillEntries: { select: { voidedAt: true } } },
  })
  if (!r) return null
  const day = await prisma.reservationDay.findUnique({
    where: {
      reservationId_date: { reservationId, date: new Date(siteDayKey(siteTz())) },
    },
    select: { operationalStatus: true },
  })
  return deriveState({
    status: r.status,
    operationalStatus: r.operationalStatus,
    todayOperationalStatus: day?.operationalStatus ?? null,
    isComp: r.isComp,
    settled: r.tillEntries.some((e) => e.voidedAt === null),
  })
}

/** Expected post-state per the TABLE (unspecified axes carry over from pre). */
function tablePost(pre: CompoundState, event: EventName, conds: Parameters<typeof resolveTransition>[2] = []) {
  const row = resolveTransition(pre, event, conds)
  expect(row, `table has no row for ${event} from ${JSON.stringify(pre)} [${conds}]`).not.toBeNull()
  return {
    kind: row!.post.kind ?? pre.kind,
    pay: row!.post.pay ?? pre.pay,
    occ: row!.post.occ ?? pre.occ,
    deleted: row!.post.deleted === true,
  }
}

const expectState = (actual: CompoundState | null, expected: { kind: string; pay: string; occ: string }) => {
  expect(actual).not.toBeNull()
  expect({ kind: actual!.kind, pay: actual!.pay, occ: actual!.occ })
    .toEqual({ kind: expected.kind, pay: expected.pay, occ: expected.occ })
}

async function nSeats(n: number, startNumber = 1) {
  const items = []
  for (let i = 0; i < n; i++) {
    items.push(await createTestInventoryItem(user.id, site.id, { number: startNumber + i, price: 10 }))
  }
  return items
}

/** Real-flow cash walk-in: created via the actual action (settled ⇒ till + receipt). */
async function cashWalkIn(n: number, opts: { settled?: boolean; until?: string } = {}) {
  const items = await nSeats(n)
  const r = await reserveItems(
    site.id, items.map((i) => i.id), 'Guest', undefined, undefined, opts.until, undefined,
    opts.settled ?? true,
  )
  expect(r.status).toBe('ok')
  return { reservationId: (r as { reservationId: string }).reservationId, items }
}

const activeTillSum = async (reservationId: string) => {
  const agg = await prisma.tillEntry.aggregate({
    where: { reservationId, voidedAt: null },
    _sum: { amount: true },
  })
  return agg._sum.amount ?? 0
}

/**
 * "Tomorrow" AT THE VENUE, as a YYYY-MM-DD `until` string.
 *
 * This has to be the site's civil day, not a UTC one. `until` is resolved by
 * `resolveStayBounds` → `siteDayBounds` against the SITE's timezone, and the
 * fixture site sits in Europe/Helsinki (from its hardcoded coordinates). A
 * UTC-derived "now + 24 h" therefore names the venue's TODAY, not its tomorrow,
 * for every instant after the venue's midnight but before UTC's — which on a
 * CEST runner is the hour between 23:00 and midnight, every night. The stay
 * then lands on a single civil day, `hasFutureDays` is false, and a depart that
 * should cycle to `expected` terminates at `departed` instead.
 *
 * Noon UTC is used as the anchor instant so adding a day cannot skip or repeat
 * one across any DST transition.
 */
const tomorrowStr = () => {
  const d = new Date(`${siteDayKey(siteTz())}T12:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

// ─── GREEN cells — action behavior matches the table ─────────────────────────

describe('GREEN cells (table ⇔ action agree)', () => {
  it('staff.walkIn.cash → walkin·settled·present, till + receipt recorded', async () => {
    const { reservationId } = await cashWalkIn(2)
    const post = tablePost(null as never, 'staff.walkIn.cash')
    expectState(await stateOf(reservationId), post)
    expect(await activeTillSum(reservationId)).toBe(20)
    expect(await prisma.invoice.count({ where: { reservationId } })).toBe(1) // PARTNER receipt
  })

  it('staff.walkIn.card → walkin·unsettled·present, NO till entry', async () => {
    const { reservationId } = await cashWalkIn(1, { settled: false })
    expectState(await stateOf(reservationId), tablePost(null as never, 'staff.walkIn.card'))
    expect(await activeTillSum(reservationId)).toBe(0)
  })

  it('staff.settle: unsettled → settled with till entry', async () => {
    const { reservationId } = await cashWalkIn(1, { settled: false })
    const pre = (await stateOf(reservationId))!
    const res = await settleReservation(site.id, reservationId, 10)
    expect(res.status).toBe('ok')
    expectState(await stateOf(reservationId), tablePost(pre, 'staff.settle'))
    expect(await activeTillSum(reservationId)).toBe(10)
  })

  it('staff.depart (lastDay): settled walkin → departed, money untouched', async () => {
    const { reservationId } = await cashWalkIn(1)
    const pre = (await stateOf(reservationId))!
    expect((await markDeparted(site.id, reservationId)).status).toBe('ok')
    expectState(await stateOf(reservationId), tablePost(pre, 'staff.depart', ['lastDay']))
    expect(await activeTillSum(reservationId)).toBe(10)
  })

  it('staff.depart (hasFutureDays): multiday walkin cycles to expected', async () => {
    const { reservationId } = await cashWalkIn(1, { until: tomorrowStr() })
    const pre = (await stateOf(reservationId))!
    expect((await markDeparted(site.id, reservationId)).status).toBe('ok')
    expectState(await stateOf(reservationId), tablePost(pre, 'staff.depart', ['hasFutureDays']))
  })

  it('staff.resume: between-days walkin re-seats without new money', async () => {
    const { reservationId } = await cashWalkIn(1, { until: tomorrowStr() })
    await markDeparted(site.id, reservationId) // → expected (between days)
    const pre = (await stateOf(reservationId))!
    expect(pre.occ).toBe('expected')
    expect((await resumeWalkIn(site.id, reservationId)).status).toBe('ok')
    expectState(await stateOf(reservationId), tablePost(pre, 'staff.resume'))
    expect(await activeTillSum(reservationId)).toBe(20) // 2 civil days × €10 — unchanged by resume
  })

  it('staff.resume.undoDepart: same-day departed walk-in re-seats, till untouched (P4 slice 2 capability)', async () => {
    const { reservationId } = await cashWalkIn(1)
    await markDeparted(site.id, reservationId) // lastDay → departed
    const pre = (await stateOf(reservationId))!
    expect(pre.occ).toBe('departed')

    expect((await undoDepartWalkIn(site.id, reservationId)).status).toBe('ok')
    expectState(await stateOf(reservationId), tablePost(pre, 'staff.resume.undoDepart', ['sameCivilDay']))
    expect(await activeTillSum(reservationId)).toBe(10)
  })

  it('staff.resume.undoDepart: conflicts when the freed bed was re-let in between', async () => {
    const { reservationId, items } = await cashWalkIn(1)
    await markDeparted(site.id, reservationId)
    // Re-let the same seat to a new party
    const relet = await reserveItems(site.id, [items[0]!.id], 'NewGuest', undefined, undefined, undefined, undefined, true)
    expect(relet.status).toBe('ok')

    const res = await undoDepartWalkIn(site.id, reservationId)
    expect(res.status).toBe('error')
    expect((await stateOf(reservationId))!.occ).toBe('departed') // unchanged
  })

  it('staff.checkIn: online·complete·expected → present', async () => {
    const [item] = await nSeats(1)
    const { start, end } = siteDayBounds(siteTz())
    const online = await createTestReservation(user.id, site.id, [item!.id], {
      status: 'complete', operationalStatus: 'expected', from: start, to: end,
    })
    const pre = (await stateOf(online.id))!
    expect((await checkInReservation(site.id, online.id)).status).toBe('ok')
    expectState(await stateOf(online.id), tablePost(pre, 'staff.checkIn'))
  })

  it('staff.noShow: online·complete·expected → no-show', async () => {
    const [item] = await nSeats(1)
    const { start, end } = siteDayBounds(siteTz())
    const online = await createTestReservation(user.id, site.id, [item!.id], {
      status: 'complete', operationalStatus: 'expected', from: start, to: end,
    })
    const pre = (await stateOf(online.id))!
    expect((await markNoShow(site.id, online.id)).status).toBe('ok')
    expectState(await stateOf(online.id), tablePost(pre, 'staff.noShow'))
  })

  it('staff.hold → hold·none·expected; staff.releaseHold deletes (zero-money, I4-legal)', async () => {
    const items = await nSeats(1)
    expect((await holdBeds(site.id, [items[0]!.id])).status).toBe('ok')
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    expectState(await stateOf(hold.id), tablePost(null as never, 'staff.hold'))

    const pre = (await stateOf(hold.id))!
    expect(tablePost(pre, 'staff.releaseHold').deleted).toBe(true)
    expect((await releaseHold(site.id, items[0]!.id)).status).toBe('ok')
    expect(await stateOf(hold.id)).toBeNull()
  })

  it('convert.holdToWalkIn.whole (cash): hold → walkin·settled·present with till', async () => {
    const items = await nSeats(1)
    await holdBeds(site.id, [items[0]!.id])
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    const pre = (await stateOf(hold.id))!
    const res = await convertHoldToWalkIn(
      site.id, items[0]!.id, undefined, undefined, undefined, undefined, true, undefined, true,
    )
    expect(res.status).toBe('ok')
    expectState(await stateOf(hold.id), tablePost(pre, 'convert.holdToWalkIn.whole', ['cash']))
    expect(await activeTillSum(hold.id)).toBe(10)
  })
})

// ─── Formerly-RED cells — the bug ledger, flipped GREEN by P4 slice 1 ────────
//     (unreserveItem / markDeparted split / splitWalkInSeat / checkInReservation
//     migrated onto applyTransition on 2026-08-11). Kept in their own block as
//     the permanent regression record of B1a/B1b/B1c, D12, D2, D10.

describe('Formerly-RED cells (bug ledger — fixed by the P4 slice-1 migration)', () => {
  it('B1a: depart-split — the peeled party must keep its settled pay-phase', async () => {
    const { reservationId, items } = await cashWalkIn(4) // €40 settled
    const subset = items.slice(0, 2).map((i) => i.id)
    expect((await markDeparted(site.id, reservationId, undefined, subset)).status).toBe('ok')

    const peeled = await prisma.reservation.findFirstOrThrow({
      where: { id: { not: reservationId }, items: { some: { id: subset[0]! } } },
    })
    // Table: split.subset carries tillPartition — the peeled reservation stays settled.
    expect((await stateOf(peeled.id))!.pay).toBe('settled')
  })

  it('B1b: depart-split — till evidence must partition with the seats (I1)', async () => {
    const { reservationId, items } = await cashWalkIn(4) // €40, one entry on the original
    await markDeparted(site.id, reservationId, undefined, items.slice(0, 2).map((i) => i.id))
    // Table: original keeps exactly its remaining share (€20), not the full €40.
    expect(await activeTillSum(reservationId)).toBe(20)
  })

  it('B1c: splitWalkInSeat — the peeled seat must carry its till share', async () => {
    const { reservationId, items } = await cashWalkIn(2) // €20 settled
    const res = await splitWalkInSeat(site.id, reservationId, items[0]!.id)
    expect(res.status).toBe('ok')
    const newId = (res as { reservationId: string }).reservationId
    expect((await stateOf(newId))!.pay).toBe('settled')
    expect(await activeTillSum(newId)).toBe(10)
  })

  it('D12/I4: refund-unreserve must KEEP the money row as refunded + credit note', async () => {
    const { reservationId, items } = await cashWalkIn(1) // settled, receipted
    expect((await unreserveItem(site.id, items[0]!.id)).status).toBe('ok')
    // Table: walkin·settled --unreserve.whole--> refunded, kept:true, creditNoteIssue.
    const after = await prisma.reservation.findUnique({ where: { id: reservationId } })
    expect(after).not.toBeNull() // currently: hard-deleted
    expect(after!.status).toBe('refunded')
    expect(
      await prisma.invoice.count({ where: { reservationId, creditsInvoiceId: { not: null } } }),
    ).toBe(1)
  })

  it('D2: seat-mode unreserve must move the freed seat’s cash out of the till (partition)', async () => {
    const { reservationId, items } = await cashWalkIn(2) // €20 settled
    expect((await unreserveItem(site.id, items[0]!.id, undefined, false)).status).toBe('ok')
    // Table: seatDisconnect + tillPartition — original keeps €10; today the full €20 stays.
    expect(await activeTillSum(reservationId)).toBe(10)
  })

  it('D10: check-in must reject a hold (kind guard)', async () => {
    const items = await nSeats(1)
    await holdBeds(site.id, [items[0]!.id])
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    // Table: staff.checkIn has no row for kind=hold → the action must error.
    expect(resolveTransition((await stateOf(hold.id))!, 'staff.checkIn')).toBeNull()
    expect((await checkInReservation(site.id, hold.id)).status).toBe('error')
  })
})

// ─── collect.rollback (founder 2026-12-17) — a failed card payment leaves the seat as it was ──

describe('collect.rollback cells (card walk-in on a paid site)', () => {
  const cardWalkIn = async (n: number) => {
    const items = await nSeats(n)
    const r = await reserveItems(site.id, items.map((i) => i.id), 'Guest', undefined, undefined, undefined, undefined, false)
    expect(r.status).toBe('ok')
    return { reservationId: (r as { reservationId: string }).reservationId, items }
  }

  it('walkin·unsettled·present + marker → chooser closed → row deleted, the seat is bookable again', async () => {
    const { reservationId, items } = await cardWalkIn(2)
    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(row.collectRollback).toEqual({ v: 1, mode: 'delete' })
    // Table: collect.rollback [rollbackDelete] → deleted.
    expect(tablePost((await stateOf(reservationId))!, 'collect.rollback', ['rollbackDelete']).deleted).toBe(true)

    expect(await cancelCollection(site.id, reservationId)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    expect(await prisma.reservation.findUnique({ where: { id: reservationId } })).toBeNull()
    // Idempotent: a second close is the same answer, and the seats can be booked again.
    expect(await cancelCollection(site.id, reservationId)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    const again = await reserveItems(site.id, items.map((i) => i.id), 'Next', undefined, undefined, undefined, undefined, true)
    expect(again.status).toBe('ok')
  })

  it('a cash walk-in carries NO marker, so closing anything leaves it alone', async () => {
    const { reservationId } = await cashWalkIn(1)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })).collectRollback).toBeNull()
    expect((await cancelCollection(site.id, reservationId)).status).toBe('ok')
    expect(await prisma.reservation.findUnique({ where: { id: reservationId } })).not.toBeNull()
  })

  it('hold + card → chooser closed → the hold is back exactly as it was', async () => {
    const items = await nSeats(1)
    await holdBeds(site.id, [items[0]!.id])
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    const conv = await convertHoldToWalkIn(site.id, items[0]!.id, undefined, 'Hanna', undefined, undefined, true, undefined, false)
    expect(conv.status).toBe('ok')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: hold.id } })).collectRollback).toMatchObject({ v: 1, mode: 'restoreHold' })

    expect(await cancelCollection(site.id, hold.id)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    const back = await prisma.reservation.findUniqueOrThrow({ where: { id: hold.id } })
    expect(back.status).toBe('held')
    expect(back.operationalStatus).toBe('expected')
    expect(back.collectRollback).toBeNull()
    expect(back.guestName).toBe(hold.guestName)
    expect(back.paymentAmount).toBe(hold.paymentAmount)
  })

  it('a collect that FAILED at the provider (pay.fail bound to the ref) rolls the seating back — the row is gone', async () => {
    const { reservationId } = await cardWalkIn(1)
    await prisma.reservation.update({ where: { id: reservationId }, data: { status: 'processing', paymentRef: 'tr_failedxxxx1' } })
    const res = await applyTransition(reservationId, 'pay.fail', { ref: 'tr_failedxxxx1' })
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'rolled-back', rollback: 'deleted' } })
    expect(await prisma.reservation.findUnique({ where: { id: reservationId } })).toBeNull()
    // The floor's status poll now reads the gone row as a rolled-back failure, never "not found".
    expect(await getCollectStatus(site.id, reservationId)).toEqual({ status: 'ok', paymentStatus: 'failed', rolledBack: true })
  })

  it('hold + card + FAILED collect (pay.fail) → the hold is back, payment fields cleared', async () => {
    const items = await nSeats(1)
    await holdBeds(site.id, [items[0]!.id])
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    await convertHoldToWalkIn(site.id, items[0]!.id, undefined, undefined, undefined, undefined, true, undefined, false)
    await prisma.reservation.update({ where: { id: hold.id }, data: { status: 'processing', paymentRef: 'tr_failedxxxx2' } })
    const res = await applyTransition(hold.id, 'pay.fail', { ref: 'tr_failedxxxx2' })
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'rolled-back', rollback: 'restored' } })
    const back = await prisma.reservation.findUniqueOrThrow({ where: { id: hold.id } })
    expect(back).toMatchObject({ status: 'held', operationalStatus: 'expected', paymentRef: null, collectRollback: null })
  })

  it('a subset of a hold paid by card, then failed → its seat goes back to the hold, the child row is gone', async () => {
    const items = await nSeats(2)
    await holdBeds(site.id, items.map((i) => i.id))
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    const conv = await convertHoldToWalkIn(site.id, items[0]!.id, undefined, undefined, undefined, undefined, false, undefined, false)
    const childId = (conv as { reservationId: string }).reservationId
    expect(childId).not.toBe(hold.id)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: childId } })).collectRollback).toEqual({ v: 1, mode: 'mergeIntoHold', parentId: hold.id })

    expect(await cancelCollection(site.id, childId)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    expect(await prisma.reservation.findUnique({ where: { id: childId } })).toBeNull()
    const parent = await prisma.reservation.findUniqueOrThrow({ where: { id: hold.id }, include: { items: true } })
    expect(parent.status).toBe('held')
    expect(parent.items.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort())
  })

  it('collect.start that cannot create the checkout (no provider account): the action reports rolledBack and the seat is free', async () => {
    process.env.CONSUMER_APP_URL = 'https://consumer.example'
    const { reservationId, items } = await cardWalkIn(1)
    const res = await collectReservationPayment(site.id, reservationId)
    expect(res).toMatchObject({ status: 'error', rolledBack: true, errors: ["Payment didn't go through"] })
    expect(await prisma.reservation.findUnique({ where: { id: reservationId } })).toBeNull()
    expect((await reserveItems(site.id, [items[0]!.id], 'Next', undefined, undefined, undefined, undefined, true)).status).toBe('ok')
  })

  it('REGRESSION (browser test): hold with today\'s day row at `expected` → card convert → IMMEDIATE collect is not rejected', async () => {
    // The grid load materialises today's ReservationDay row for a hold as `expected`. A conversion
    // that left it there made the machine read the walk-in as `expected`: collect.start was rejected
    // ("can only be collected for an unsettled walk-in") with no attempt, and the rollback could not
    // undo the conversion either (it needs `present`) — the seat stayed a marked walk-in.
    process.env.CONSUMER_APP_URL = 'https://consumer.example'
    const items = await nSeats(1)
    await holdBeds(site.id, [items[0]!.id])
    const hold = await prisma.reservation.findFirstOrThrow({ where: { status: 'held' } })
    const date = new Date(siteDayKey(siteTz()))
    await prisma.reservationDay.upsert({
      where: { reservationId_date: { reservationId: hold.id, date } },
      create: { reservationId: hold.id, date, operationalStatus: 'expected' },
      update: { operationalStatus: 'expected' },
    })

    await convertHoldToWalkIn(site.id, items[0]!.id, undefined, undefined, undefined, undefined, true, undefined, false)
    expect((await prisma.reservationDay.findUniqueOrThrow({ where: { reservationId_date: { reservationId: hold.id, date } } })).operationalStatus).toBe('walked-in')
    expect((await stateOf(hold.id))!.occ).toBe('present')

    // No provider account in the harness: the start FAILS at the provider (after passing the guards)
    // and the server rolls the conversion back. Before the fix it was rejected at the guard instead.
    const res = await collectReservationPayment(site.id, hold.id)
    expect(res).toMatchObject({ status: 'error', rolledBack: true })
    const back = await prisma.reservation.findUniqueOrThrow({ where: { id: hold.id } })
    expect(back).toMatchObject({ status: 'held', operationalStatus: 'expected', collectRollback: null })
    expect((await prisma.reservationDay.findUniqueOrThrow({ where: { reservationId_date: { reservationId: hold.id, date } } })).operationalStatus).toBe('expected')
  })

  it('paid → complete, and the marker is spent (cleared)', async () => {
    const { reservationId } = await cardWalkIn(1)
    await prisma.reservation.update({
      where: { id: reservationId },
      data: { status: 'processing', paymentRef: 'pi_demo_1700000000' },
    })
    // A demo ref verifies as paid through the same core path as a real provider.
    expect(await getCollectStatus(site.id, reservationId)).toMatchObject({ status: 'ok', paymentStatus: 'complete' })
    const row = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(row.status).toBe('complete')
    expect(row.collectRollback).toBeNull()
  })

  it('a poll of a row that is gone answers failed + rolledBack (not "not found")', async () => {
    expect(await getCollectStatus(site.id, 'cdoesnotexist000000000000')).toEqual({
      status: 'ok', paymentStatus: 'failed', rolledBack: true,
    })
  })
})

// ─── Coverage manifest — every table event is covered or explicitly deferred ──

const COVERED: EventName[] = [
  'staff.walkIn.cash', 'staff.walkIn.card', 'staff.settle', 'staff.depart',
  'staff.resume', 'staff.checkIn', 'staff.noShow', 'staff.hold',
  'staff.releaseHold', 'convert.holdToWalkIn.whole', 'staff.unreserve.whole',
  'staff.resume.undoDepart',
  'staff.unreserve.seat', 'split.subset',
  'collect.rollback',
]

/** Shrink-only: move an event to COVERED when its cells land. Never grows silently. */
const DEFERRED: Record<string, string> = {
  'consumer.book.paid': 'consumer app action — user-app matrix (P4 scope)',
  'consumer.book.free': 'consumer app action — user-app matrix (P4 scope)',
  'staff.comp': 'same create+delete shape as hold; cells with P4 comp migration',
  'staff.block': 'same create+delete shape as hold; cells with P4 block migration',
  'pay.initiate': 'payment rail — Mollie/demo env harness needed',
  'pay.initiate.fail': 'payment rail — Mollie/demo env harness needed',
  'collect.start': 'machine-level integration coverage in @repo/data (demo + provider-failure revert); driving the ACTION needs DEMO_MODE at module load',
  'pay.confirm': 'executor live (invoiceOnline); webhook/poll drivers migrate with the user-app slice (f)',
  'pay.fail': 'machine-level integration coverage in @repo/data (collecting → unsettled revert)',
  'collect.abandon': 'machine-level integration coverage in @repo/data (paid-race → pay.confirm; revert-never-delete)',
  'pay.refund.webhook': 'user-app webhook driver',
  'staff.move': 'covered by existing moveReservation action tests; matrix cells with P4',
  'convert.holdToWalkIn.subset': 'subset-convert cells with P4 convert migration',
  'staff.uncomp': 'with staff.comp cells',
  'staff.unblock': 'with staff.block cells',
  'partner.cancel': 'refund/cancel decoupling cells with P4 cancel migration',
  'partner.refund': 'needs Mollie refund stub',
  'user.cancel': 'consumer app action, machine-delegating since slice (f) — user-app matrix later',
  'user.delete': 'consumer app action, machine-delegating since slice (f) — user-app matrix later',
  'staff.removeFailed': 'trivial delete; cells with P4',
  'cron.gc': 'cron route driver — cells with P4 cron migration (I4 sweep change)',
}

describe('matrix coverage manifest', () => {
  it('every table event is exactly one of COVERED / DEFERRED', () => {
    const covered = new Set<string>(COVERED)
    const deferred = new Set(Object.keys(DEFERRED))
    for (const e of EVENTS) {
      const inC = covered.has(e)
      const inD = deferred.has(e)
      expect(inC || inD, `event ${e} is unclassified — add matrix cells or defer with a reason`).toBe(true)
      expect(inC && inD, `event ${e} is both covered and deferred`).toBe(false)
    }
    for (const e of [...covered, ...deferred]) {
      expect(EVENTS as readonly string[]).toContain(e)
    }
  })
})
