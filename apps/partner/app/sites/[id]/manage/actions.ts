'use server'

import { revalidatePath } from 'next/cache'
import { verifySiteAccess, verifySiteAdmin } from '@/lib/auth-helpers'
import prisma from '@repo/data/PrismaCient'
import { checkHamacaLimit, hamacaLimitMessage } from '@repo/data/plan-gate'
import { paymentsGateError } from '@/lib/plan-features'
import {
  reserveWithConflictGuard,
  moveReservationWithConflictGuard,
  createRentalBookingsWithGuard,
} from '@repo/data/reservations'
import { issueReservationRefund } from '@repo/data/refund'
import { guestFeeFields } from '@/lib/guest-fee-fields'
import { reverifyCollectingReservation } from '@/lib/collect-settle'
import {
  FRESH_CARD_WALKIN_ROLLBACK,
  restoreHoldMarker,
  mergeIntoHoldMarker,
  type CollectRollback,
} from '@repo/data/collect-rollback'
import { rollbackCollectWalkIn } from '@repo/data/collect-sweep'
import {
  startRentalCollect,
  reverifyCollectingRentalGroup,
  abandonRentalCollect,
} from '@repo/data/collect'
import { getOpenTill, getOpenTillsByEmployee, getOpenTillItemsByEmployee, closeAllOpenTills, closeEmployeeTill, getTillByEmployee, getEmployeeShiftItems, recordSettlement, voidSettlementsForReservation, voidSettlementsForRentalBooking } from '@repo/data/till'
import type { EmployeeTill, EmployeeShift, EmployeeOpenTill, EmployeeCashTotal } from '@repo/data/till'
import {
  getRevenueByChannelByDay,
  summarizeRevenueByChannel,
  getOccupancyByDay,
  summarizeOccupancy,
  getReservationDayStats,
  summarizeReservationStats,
  toFiguresCsv,
  type DailyRevenueByChannel,
  type ChannelRevenueSummary,
  type DailyOccupancy,
  type OccupancySummary,
  type DailyReservationStats,
  type ReservationStatsSummary,
} from '@repo/data/analytics'
import { processConfirmedReservation, processCashRentalBooking } from '@repo/data/payment'
import { getVivaClient } from '@repo/data/viva'
import { applyDayTransition } from './reservation-day'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import { providerFromRef } from '@repo/data/payment-refs'
import { round } from '@repo/data/payment-math'
import { guestTotal } from '@repo/data/guest-fee'
import { refundPaymentFull } from '@/lib/refund-payment'
import { availabilityFor } from '@repo/data/payment-providers/availability'
import { ensureTerminalLocation, createConnectionToken } from '@repo/data/stripe'
import { siteDayKey, siteDayBounds } from '@repo/data/site-day'
import type { SiteTimezone } from '@repo/data/site-day'
import type { Prisma } from '@prisma/client'
import dayjs from 'dayjs'
import {
  RESERVATION_PAID_IN_CASH,
  RESERVATION_HELD,
  RESERVATION_COMPLETE,
  RESERVATION_PROCESSING,
  RESERVATION_CANCELED,
  RESERVATION_REFUNDED,
  RESERVATION_PAYMENT_FAILED,
  RENTAL_COMPLETE,
  RENTAL_PROCESSING,
  RENTAL_REFUNDED,
  RENTAL_CANCELED,
  OP_EXPECTED,
  OP_CHECKED_IN,
  OP_WALKED_IN,
  OP_DEPARTED,
  OP_NO_SHOW,
  OP_RESERVED,
  OP_RETURNED,
  OP_PICKED_UP,
  OP_COMP,
  BLOCKING_STATUSES,
} from '@repo/data/reservation-status'

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Thin wrapper around the canonical `verifySiteAccess` helper (lib/auth-helpers.ts).
 * Kept as a local alias so all existing `verifySiteOwnership(siteId, accessKey)` call
 * sites inside this file are untouched; the single-implementation guarantee lives in
 * `verifySiteAccess`.
 */
async function verifySiteOwnership(
  siteId: string,
  accessKey?: string,
): Promise<{ error: string } | { userId: string }> {
  const { userId, error } = await verifySiteAccess(siteId, accessKey)
  return error ? { error } : { userId: userId! }
}

/**
 * Resolve a floor-staff attribution id for stamping on an on-site transaction.
 *
 * The current worker is chosen on the device (a toolbar chip) and passed to the
 * action; we validate it belongs to THIS account before trusting it. Returns the
 * id only when the employee exists and `employee.accountId === accountUserId`
 * (the site owner's userId === the account key). Anything else — unset, unknown,
 * or a cross-account id — resolves to `null` so a stale/spoofed selection is
 * silently dropped rather than blocking the booking or mis-attributing it.
 */
async function resolveEmployeeId(
  employeeId: string | undefined,
  accountUserId: string,
): Promise<string | null> {
  if (!employeeId) return null
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { accountId: true },
  })
  return employee && employee.accountId === accountUserId ? employeeId : null
}

/**
 * Issue a PARTNER-only cash receipt (no commission) for a cash reservation.
 *
 * Non-blocking: a failure here must not roll back or error the cash sale —
 * the till entry is the source of truth; the receipt is audit trail only.
 * Idempotent via processConfirmedReservation's own invoice-existence guard.
 *
 * Do NOT call this for the collectReservationPayment (QR / venue provider) path — that
 * path creates PARTNER + PLATFORM invoices via the normal (non-skipped) flow.
 */
async function issueCashReservationReceipt(reservationId: string): Promise<void> {
  try {
    await processConfirmedReservation(reservationId, { skipCommission: true, skipEmail: true })
  } catch (e) {
    console.error('[cash-receipt] reservation', reservationId, e)
  }
}

/**
 * End-of-window for a "blocked" (out-of-service) bed. A block is **sticky**: it
 * survives the daily rollover (overlaps every day's manage query) and stays out
 * of online inventory until the operator taps Unblock — modelling Alonso's
 * `desactivada` lifecycle while keeping our "block" vocabulary. Walk-ins/holds
 * keep a today-scoped `to` and still expire via the cleanup cron; a block's `to`
 * is never `< now`, so the cron never sweeps it. A far-future sentinel (not a
 * true "infinity") keeps it a plain timestamp that ordinary date-overlap queries
 * match without special-casing.
 */
const OUT_OF_SERVICE_TO = new Date('2999-12-31T23:59:59.999Z')

/**
 * Collect rollback marker (founder 2026-12-17): a staff CARD walk-in on a PAID site (anything
 * seated with `recordCashSettlement === false` and a price > 0) must leave the sunbed as it was if
 * the payment fails / is cancelled / is interrupted. The marker is written in the SAME write that
 * creates / converts the row; a cash seating, a free site or a €0 stay carries none (never a bare
 * `null`: the field is omitted).
 */
/**
 * A hold converted to a walk-in IN PLACE must carry today's `ReservationDay` row with it. The
 * machine derives occupancy from that row (`deriveState` prefers `todayOperationalStatus`), and a
 * hold's row says `expected`: until something re-syncs it (the next grid load does) the converted
 * walk-in reads as `expected`, so an immediate `collect.start` is rejected and a rollback
 * (`collect.rollback` needs `present`) cannot undo it. Writing it here closes that window.
 */
async function syncConvertedDayRow(
  reservationId: string,
  site: { timeZone?: string | null; locationLat?: string | null; locationLng?: string | null } | null,
  checkedInAt: Date,
) {
  await applyDayTransition({ id: reservationId }, site ?? {}, { operationalStatus: OP_WALKED_IN, checkedInAt })
}

const withRollbackMarker = (marker: CollectRollback | null): { collectRollback?: Prisma.InputJsonValue } =>
  marker ? { collectRollback: marker as unknown as Prisma.InputJsonValue } : {}

/**
 * Build the SiteTimezone input for siteDayBounds / siteDayKey from raw Prisma
 * site fields (String lat/lng columns). Used by every on-site create action so
 * from/to dates are anchored to the venue's civil day, not the server's TZ.
 */
function buildSiteTimezone(site: {
  timeZone?: string | null
  locationLat?: string | null
  locationLng?: string | null
}): SiteTimezone {
  return {
    timeZone: site.timeZone,
    latitude: site.locationLat ? parseFloat(site.locationLat) : undefined,
    longitude: site.locationLng ? parseFloat(site.locationLng) : undefined,
  }
}

/**
 * Resolve the multi-day `to` bound (and, for convenience, `from`) for an
 * on-site create action from an optional `until` (YYYY-MM-DD) string. A stay
 * always starts today (`from` = start of the venue-local civil day); `until`
 * optionally widens `to` past end-of-today. Shared validation rules (parseable
 * date, not in the past, max 90 days out) — SAME error strings on every call
 * site, asserted by existing unit tests. Returns `{ error }` on a validation
 * failure; callers must short-circuit with `{ status: 'error', errors: [error] }`.
 *
 * Not exported (this file is `'use server'`, so all exports must be async
 * server actions) — a plain sync local helper avoids that constraint entirely.
 */
function resolveStayBounds(
  siteTz: SiteTimezone,
  until?: string,
): { from: Date; to: Date } | { error: string } {
  const { start: fromDate, end: todayEnd } = siteDayBounds(siteTz)
  if (!until) return { from: fromDate, to: todayEnd }
  if (isNaN(Date.parse(until))) {
    return { error: 'Invalid date format' }
  }
  const days = dayjs(until).startOf('day').diff(dayjs().startOf('day'), 'day')
  if (days < 0) {
    return { error: 'End date cannot be in the past' }
  }
  if (days > 90) {
    return { error: 'Date range cannot exceed 90 days' }
  }
  // Noon UTC (12:00:00Z) is safely within the civil day for all real venue
  // offsets (UTC-12 to UTC+14), so passing it as `now` to siteDayBounds gives
  // the correct day's end regardless of server timezone.
  return { from: fromDate, to: siteDayBounds(siteTz, new Date(until + 'T12:00:00.000Z')).end }
}

/**
 * Venue-local "today" civil-day bounds for a site — the SAME window the on-site
 * create actions (reserveItem/holdBed/compBed…) use to stamp from/to.
 *
 * Every remove/release/lookup action that filters reservations by "today" MUST
 * use this, not `dayjs().startOf('day')` (the server TZ). On a prod server (UTC)
 * hosting a venue in another TZ, a hold/comp/walk-in stored for the venue's civil
 * day has `from` = venue-midnight, which is the *previous* UTC day — so a
 * server-TZ "today" window (or, worse, a containment filter) fails to match it
 * and the bed becomes impossible to release/remove. Locally the bug hides because
 * the dev server TZ ≈ the venue TZ. Returns { start, end } as UTC Date instants.
 */
async function siteTodayBounds(siteId: string): Promise<{ start: Date; end: Date }> {
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  return siteDayBounds(buildSiteTimezone(site ?? {}))
}

/**
 * Returns all other member IDs of the item's SunbedGroup — the ONLY pairing
 * representation since track 021 P1. For a 2-member unit this returns exactly
 * one id, identical to the old getPairItemId behaviour.
 */
async function getGroupMemberIds(itemId: string): Promise<string[]> {
  const item = await prisma.inventoryItem.findUnique({
    where: { id: itemId },
    select: {
      sunbedGroupId: true,
    },
  })
  if (!item) return []

  // Prefer SunbedGroup (authoritative for co-booking) when present
  if (item.sunbedGroupId) {
    const siblings = await prisma.inventoryItem.findMany({
      where: { sunbedGroupId: item.sunbedGroupId, id: { not: itemId } },
      select: { id: true },
    })
    return siblings.map((s) => s.id)
  }

  // Track 021 P1: the legacy pairId/pairedBy fallback is gone — SunbedGroup is
  // the only pairing representation (audit: no row anywhere carries a pairId
  // without a group, so this branch was unreachable).
  return []
}

// ─── Per-day status helpers ──────────────────────────────────────────────────

/**
 * Returns the operationalStatus from today's ReservationDay row, or null when
 * no row exists yet (row will be created lazily by resolveTodayRow / page load).
 * Used by the transition actions to check today's actual state before mutating.
 */
async function getTodayStatus(
  reservationId: string,
  site: { timeZone?: string | null; locationLat?: string | null; locationLng?: string | null },
): Promise<string | null> {
  const todayKey = siteDayKey({
    timeZone: site.timeZone,
    latitude: site.locationLat ? parseFloat(site.locationLat) : undefined,
    longitude: site.locationLng ? parseFloat(site.locationLng) : undefined,
  })
  const row = await prisma.reservationDay.findUnique({
    where: { reservationId_date: { reservationId, date: new Date(todayKey) } },
    select: { operationalStatus: true },
  })
  return row?.operationalStatus ?? null
}

// ─── Walk-in: Place a customer on an empty bed ──────────────────────────────

export async function reserveItem(
  siteId: string,
  itemId: string,
  guestName?: string,
  internalNotes?: string,
  accessKey?: string,
  until?: string,
  applyToPair: boolean = true,
  employeeId?: string,
  recordCashSettlement: boolean = false,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Expand group/pair siblings FIRST so the conflict guard checks all affected
  // beds atomically (fixes the pair-expansion double-booking: previously the
  // conflict check ran on only the requested itemId, then siblings were added
  // after — so a sibling already booked was invisible to the check).
  const allItemIds = [itemId]
  if (applyToPair) {
    const memberIds = await getGroupMemberIds(itemId)
    for (const mid of memberIds) {
      if (!allItemIds.includes(mid)) allItemIds.push(mid)
    }
  }

  // Record the cash taken so the per-worker till has € (paymentAmount is null on
  // walk-ins today — the till would be countless). Computed from DB chair prices
  // only (never a client value — payments.md); a free site charges nothing.
  const [site, priceRows] = await Promise.all([
    prisma.site.findUnique({
      where: { id: siteId },
      select: { type: true, price: true, timeZone: true, locationLat: true, locationLng: true },
    }),
    prisma.inventoryItem.findMany({ where: { id: { in: allItemIds } }, select: { price: true } }),
  ])

  // The guest is being seated now, so the stay always starts today. `until`
  // optionally extends it across multiple days; omitted means today only.
  // Dates are anchored to the venue-local civil day (not the server TZ).
  const siteTz = buildSiteTimezone(site ?? {})
  const stayBounds = resolveStayBounds(siteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds
  const paymentAmount = site?.type === 'paid'
    ? computeWalkInAmount(priceRows, site.price, fromDate, toDate)
    : 0

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  // reserveWithConflictGuard collapses availability-check + create into one
  // $transaction with a SELECT … FOR UPDATE lock on the InventoryItem rows,
  // eliminating the check-then-create race window.
  const result = await reserveWithConflictGuard({
    itemIds: allItemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: OP_WALKED_IN,
    checkedInAt: new Date(),
    paymentAmount,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: internalNotes?.slice(0, 500) || null,
    // Card walk-in on a paid site: a failed collect deletes this row (the seat is free again).
    ...withRollbackMarker(!recordCashSettlement && site?.type === 'paid' && paymentAmount > 0 ? FRESH_CARD_WALKIN_ROLLBACK : null),
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Sunbed is already reserved for part of this period'] }
  }

  // Record a cash TillEntry immediately — ONLY for genuine cash walk-ins on paid
  // sites. The Card(QR) path MUST NOT record here; it routes to collectReservationPayment
  // (venue provider) which writes its own settled TillEntry on completion. Free sites always
  // produce paymentAmount=0 so the guard below is purely defensive.
  if (recordCashSettlement && site?.type === 'paid' && paymentAmount > 0) {
    await recordSettlement({
      siteId,
      reservationId: result.reservationId,
      employeeId: stampedEmployeeId,
      amount: paymentAmount,
    })
    await issueCashReservationReceipt(result.reservationId)
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', reservationId: result.reservationId }
}

// ─── Release bed: walk-in departs or no-show ────────────────────────────────

/**
 * MIGRATED onto the state machine (track 018 P4): the guard + writes live in
 * the transition table (`@repo/data/reservation-machine`), executed by
 * `applyTransition`. Whole mode → `staff.unreserve.whole` (settled ⇒ row KEPT
 * as refunded + till voided + credit note — money-rows-kept; unsettled ⇒
 * delete). Seat mode on a multi-seat party → `staff.unreserve.seat`
 * (disconnect + till/amount partition + credit note for the freed share).
 *
 * `_voidSettlements` is retained for caller compatibility but IGNORED: per the
 * table, unreserving a settled walk-in ALWAYS refunds (keeping the money is
 * Depart's job) — refund behavior is state-derived, not caller-chosen.
 */
export async function unreserveItem(
  siteId: string,
  itemId: string,
  accessKey?: string,
  applyToPair: boolean = true,
  _voidSettlements: boolean = true,
  employeeId?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Refund attribution (Option B): counter-entries for already-closed cash are
  // debited to the CURRENT worker's drawer — the one physically paying out.
  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  // Locate the cash walk-in this seat belongs to. Overlap-with-today + ANY
  // operational state (track 012: multiday between-days legs, departed rows).
  const reservation = await prisma.reservation.findFirst({
    where: {
      siteId,
      status: RESERVATION_PAID_IN_CASH,
      from: { lte: todayEnd },
      to: { gte: todayStart },
      items: { some: { id: itemId } },
    },
    select: { id: true, items: { select: { id: true } } },
  })
  if (!reservation) {
    return { status: 'error', errors: ['No walk-in reservation found to release'] }
  }

  // Seat scope only makes sense on a multi-seat party; otherwise whole-release.
  const seatMode = !applyToPair && reservation.items.length > 1
  const result = seatMode
    ? await applyTransition(reservation.id, 'staff.unreserve.seat', { itemIds: [itemId], employeeId: stampedEmployeeId })
    : await applyTransition(reservation.id, 'staff.unreserve.whole', { employeeId: stampedEmployeeId })

  if (result.outcome !== 'applied') {
    return { status: 'error', errors: ['No walk-in reservation found to release'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Check-in: customer arrived for their booking ───────────────────────────

/**
 * MIGRATED onto the state machine (track 018 P4). The table's `staff.checkIn`
 * row requires online·complete·expected — so holds and mid-payment rows are
 * now rejected (defacto D10): a held guest arrives via Rent/convert, a
 * mid-payment guest resolves via the payment rail first.
 */
export async function checkInReservation(siteId: string, reservationId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  const result = await applyTransition(reservationId, 'staff.checkIn')
  if (result.outcome !== 'applied') {
    const from = result.outcome === 'rejected'
      ? `${result.state.kind}·${result.state.pay}·${result.state.occ}`
      : result.outcome
    return { status: 'error', errors: [`Cannot check in from status: ${from}`] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Resume walk-in: returning multiday cash guest re-seats for the day ─────

/**
 * Re-seat a multiday cash walk-in that departed yesterday and is now back for
 * another day (the daily Depart→expected cycle). Operationally: expected →
 * walked-in, with checkedInAt stamped now.
 *
 * This is NOT a new payment: the cash was collected at the original Rent; no
 * till entry and no paymentAmount change. It mirrors the "Check-in" transition
 * but produces orange walked-in (not blue checked-in) because this is a walk-in
 * re-seat, not an online booking arrival.
 *
 * Precondition: effectiveStatus must be OP_EXPECTED (walked-in → departed →
 * expected is the multiday daily cycle). Any other status is rejected.
 */
/** MIGRATED (track 018 P4): the machine's `staff.resume` — walkin·expected → present. */
export async function resumeWalkIn(siteId: string, reservationId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  const result = await applyTransition(reservationId, 'staff.resume')
  if (result.outcome !== 'applied') {
    const from = result.outcome === 'rejected'
      ? `${result.state.kind}·${result.state.pay}·${result.state.occ}`
      : result.outcome
    return { status: 'error', errors: [`Cannot resume walk-in from status: ${from}`] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

/**
 * Undo a same-day depart on a cash walk-in — the guest came back (or the tap
 * was a mistake). NEW capability from the P1 review (departed re-seatable same
 * civil day): the machine's `staff.resume.undoDepart`, which conflict-rechecks
 * the seats (the bed may have been re-let in between) before re-seating.
 * No new money; the till is untouched.
 */
export async function undoDepartWalkIn(siteId: string, reservationId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  const result = await applyTransition(reservationId, 'staff.resume.undoDepart')
  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Seat was already re-let — cannot undo the departure'] }
  }
  if (result.outcome !== 'applied') {
    return { status: 'error', errors: ['Departure can only be undone on the same day'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Mark departed: customer left ───────────────────────────────────────────

/**
 * Mark a reservation (or a subset of seats of a cash walk-in party) as departed.
 *
 * MIGRATED onto the state machine (track 018 P4):
 * - Subset depart = `split.subset` (seats + paymentAmount + TILL EVIDENCE
 *   partition into a lineage row — B1 fix) followed by `staff.depart` on the
 *   peeled reservation. The original keeps its remaining seats untouched.
 * - Whole depart = `staff.depart`; the table branches on the interpreter-computed
 *   hasFutureDays/lastDay facts (multiday daily cycle vs terminal departed).
 * - Online complete / QR-collected reservations are not splittable — the table
 *   has no split row for them, so `splitItemIds` falls through to whole-depart
 *   (previous behavior preserved). Money is never touched by depart.
 */
export async function markDeparted(
  siteId: string,
  reservationId: string,
  accessKey?: string,
  splitItemIds?: string[],
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, items: { select: { id: true } } },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  // Normalise the split set: only item ids that actually belong to this
  // reservation, and only a STRICT subset is a split (whole selection = plain depart).
  const validSplitIds = (splitItemIds ?? []).filter((id) =>
    reservation.items.some((i) => i.id === id),
  )
  const wantsSplit =
    validSplitIds.length > 0 && validSplitIds.length < reservation.items.length

  if (wantsSplit) {
    const split = await applyTransition(reservationId, 'split.subset', {
      itemIds: validSplitIds,
    })
    if (split.outcome === 'applied' && split.newReservationId) {
      const depart = await applyTransition(split.newReservationId, 'staff.depart')
      if (depart.outcome !== 'applied') {
        return { status: 'error', errors: ['Could not depart the split seats'] }
      }
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok' }
    }
    // rejected ⇒ this kind isn't splittable (online complete / QR-collected /
    // mid-collect) — fall through to whole-reservation depart, as before.
    if (split.outcome !== 'rejected') {
      return { status: 'error', errors: ['Could not split the selected seats'] }
    }
  }

  const result = await applyTransition(reservationId, 'staff.depart')
  if (result.outcome !== 'applied') {
    const from = result.outcome === 'rejected'
      ? `${result.state.kind}·${result.state.pay}·${result.state.occ}`
      : result.outcome
    return { status: 'error', errors: [`Cannot mark departed from: ${from}`] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}
// ─── Mark no-show: customer didn't arrive ───────────────────────────────────

/** MIGRATED (track 018 P4): the machine's `staff.noShow` — kind-guarded (online·complete or walkin; holds via releaseHold). */
export async function markNoShow(siteId: string, reservationId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  const result = await applyTransition(reservationId, 'staff.noShow')
  if (result.outcome !== 'applied') {
    const from = result.outcome === 'rejected'
      ? `${result.state.kind}·${result.state.pay}·${result.state.occ}`
      : result.outcome
    return { status: 'error', errors: [`Cannot mark no-show from: ${from}`] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Update internal notes ──────────────────────────────────────────────────

export async function updateReservationNotes(
  siteId: string,
  reservationId: string,
  notes: string,
  accessKey?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  await prisma.reservation.update({
    where: { id: reservationId },
    data: { internalNotes: notes.slice(0, 500) || null },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Move reservation to different beds ─────────────────────────────────────

export async function moveReservation(
  siteId: string,
  reservationId: string,
  newItemIds: string[],
  accessKey?: string
) {
  if (!newItemIds.length) {
    return { status: 'error', errors: ['Select at least one sunbed'] }
  }
  if (newItemIds.length > 20) {
    return { status: 'error', errors: ['Too many items (max 20)'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Fast pre-check: reservation exists, belongs to this site, not in a terminal
  // operational state. (The guard also loads the reservation inside the tx — this
  // is a cheap early-fail that avoids acquiring the FOR UPDATE lock unnecessarily.)
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, operationalStatus: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }
  if (([OP_NO_SHOW, OP_DEPARTED] as string[]).includes(reservation.operationalStatus)) {
    return { status: 'error', errors: ['Cannot move a completed reservation'] }
  }

  // Verify new items belong to this site and are active
  const newItems = await prisma.inventoryItem.findMany({
    where: { id: { in: newItemIds }, siteId, status: 'active' },
  })
  if (newItems.length !== newItemIds.length) {
    return { status: 'error', errors: ['Some items not found or inactive'] }
  }

  // Expand SunbedGroup/pair siblings of the target items BEFORE calling the guard
  // so the conflict check covers all affected beds atomically. Without expansion
  // a sibling of a target item that is already occupied goes undetected.
  const allNewItemIds = [...newItemIds]
  for (const itemId of newItemIds) {
    const memberIds = await getGroupMemberIds(itemId)
    for (const mid of memberIds) {
      if (!allNewItemIds.includes(mid)) allNewItemIds.push(mid)
    }
  }

  // moveReservationWithConflictGuard collapses the conflict check + item swap into
  // one $transaction with SELECT … FOR UPDATE on the target InventoryItem rows,
  // eliminating the check-then-move race that previously allowed double-booking.
  const result = await moveReservationWithConflictGuard(reservationId, allNewItemIds)

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Target bed is already reserved for this period'] }
  }
  if (result.outcome === 'not_found') {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Move reservation to exact seats (tap-to-move / Cambio de Lugar) ─────────

/**
 * Relocate an occupancy to an EXACT set of destination seats, count-preserving
 * (Alonso's `ul()`: destination.length must equal the reservation's seat count).
 *
 * Unlike `moveReservation`, this does NOT auto-expand the destination's group —
 * the caller passes the precise destination ids (a single seat, or a same-size
 * free group). That keeps a 1-seat booking 1 seat (auto-expansion would grow it
 * onto a destination's pair partner). The same `Reservation` row is re-pointed,
 * so identity, `checkedInAt` clock, payment, and the Invoice are all preserved;
 * no money moves. Race-safe via `moveReservationWithConflictGuard`.
 */
export async function moveReservationToSeats(
  siteId: string,
  reservationId: string,
  destItemIds: string[],
  accessKey?: string
) {
  if (!destItemIds.length) {
    return { status: 'error', errors: ['Select a destination'] }
  }
  if (destItemIds.length > 20) {
    return { status: 'error', errors: ['Too many items (max 20)'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, operationalStatus: true, items: { select: { id: true } } },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }
  if (([OP_NO_SHOW, OP_DEPARTED] as string[]).includes(reservation.operationalStatus)) {
    return { status: 'error', errors: ['Cannot move a completed reservation'] }
  }

  // Count-preserving 1:1 relocate — the destination must hold exactly the same
  // number of seats the booking occupies.
  if (destItemIds.length !== reservation.items.length) {
    return { status: 'error', errors: ['Destination must be the same number of seats'] }
  }

  // Destinations must exist on this site and be real seats — active (regular) OR
  // pool (group-extra / overflow) seats, since a group booking can span extras.
  const destItems = await prisma.inventoryItem.findMany({
    where: { id: { in: destItemIds }, siteId, status: { in: ['active', 'pool'] } },
    select: { id: true },
  })
  if (destItems.length !== destItemIds.length) {
    return { status: 'error', errors: ['Some destination seats are not available'] }
  }

  // moveReservationWithConflictGuard re-points the reservation's items to exactly
  // destItemIds inside a $transaction with FOR UPDATE + a self-excluding conflict
  // check — no double-book window.
  const result = await moveReservationWithConflictGuard(reservationId, destItemIds)
  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Destination is already reserved for this period'] }
  }
  if (result.outcome === 'not_found') {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Block bed (maintenance / VIP hold) ─────────────────────────────────────

export async function blockBed(
  siteId: string,
  itemId: string,
  notes?: string,
  accessKey?: string,
  applyToPair: boolean = true,
  employeeId?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Expand group/pair siblings FIRST so the conflict check covers all affected
  // beds. Without this, a sibling already occupied would go undetected (the bug).
  const allItemIds = [itemId]
  if (applyToPair) {
    const memberIds = await getGroupMemberIds(itemId)
    for (const mid of memberIds) {
      if (!allItemIds.includes(mid)) allItemIds.push(mid)
    }
  }

  const { start: fromDate } = await siteTodayBounds(siteId)
  // Sticky out-of-service: end the block far in the future so it persists across
  // days and stays out of online inventory until Unblock (see OUT_OF_SERVICE_TO).
  const toDate = OUT_OF_SERVICE_TO

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  // reserveWithConflictGuard adds the conflict check that blockBed previously
  // lacked entirely — blocking an already-occupied bed (walk-in, reservation,
  // or existing block) is now rejected rather than creating a duplicate row.
  // With the far-future `to`, the conflict window is [today, ∞): a bed with any
  // future paid booking can't be blocked until that booking is cleared (correct —
  // you can't take a seat out of service while it still owes a guest).
  const result = await reserveWithConflictGuard({
    itemIds: allItemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: 'blocked',
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Sunbed is already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Unblock bed ────────────────────────────────────────────────────────────

export async function unblockBed(siteId: string, itemId: string, accessKey?: string, applyToPair: boolean = true) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  if (applyToPair) {
    // Pair mode: delete the whole block reservation (frees both seats).
    // Overlap-with-today (from <= todayEnd && to >= todayStart) matches a sticky
    // block whose `to` is far in the future, not just a same-day window.
    await prisma.reservation.deleteMany({
      where: {
        siteId,
        operationalStatus: 'blocked',
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
    })
  } else {
    // Single-seat mode: if the block reservation has >1 item, disconnect just
    // this seat (the partner stays blocked); otherwise delete the whole reservation.
    const reservation = await prisma.reservation.findFirst({
      where: {
        siteId,
        operationalStatus: 'blocked',
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
      include: { items: true },
    })

    if (reservation) {
      if (reservation.items.length > 1) {
        await prisma.reservation.update({
          where: { id: reservation.id },
          data: { items: { disconnect: [{ id: itemId }] } },
        })
      } else {
        await prisma.reservation.deleteMany({
          where: {
            id: reservation.id,
            siteId,
          },
        })
      }
    }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Comp bed (complimentary / gratis occupancy) ────────────────────────────

/**
 * Mark a bed as comp (complimentary — given free to a guest, staff, regular, etc.).
 * Structurally identical to a walk-in but distinct in operational status (OP_COMP)
 * so comps never collide with walk-in release queries, and the durable `isComp` flag
 * allows clean analytics reporting independent of operational lifecycle.
 *
 * Revenue impact: paymentAmount=0 → no invoice will be created → automatically
 * excluded from invoice-driven accounting. No accounting code change required.
 */
export async function compBed(
  siteId: string,
  itemId: string,
  accessKey?: string,
  applyToPair: boolean = true,
  guestName?: string,
  notes?: string,
  employeeId?: string,
  until?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const allItemIds = [itemId]
  if (applyToPair) {
    const memberIds = await getGroupMemberIds(itemId)
    for (const mid of memberIds) {
      if (!allItemIds.includes(mid)) allItemIds.push(mid)
    }
  }

  // Load timezone fields for venue-local day bounds.
  const compSite = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  const compSiteTz = buildSiteTimezone(compSite ?? {})
  const stayBounds = resolveStayBounds(compSiteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds: allItemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: OP_COMP,
    isComp: true,
    paymentAmount: 0,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Sunbed is already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Uncomp bed (end the complimentary occupancy) ───────────────────────────

export async function uncompBed(siteId: string, itemId: string, accessKey?: string, applyToPair: boolean = true) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  if (applyToPair) {
    // Pair mode: delete the whole comp reservation (frees both seats).
    await prisma.reservation.deleteMany({
      where: {
        siteId,
        operationalStatus: OP_COMP,
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
    })
  } else {
    // Single-seat mode: if the comp reservation has >1 item, disconnect just
    // this seat; otherwise delete the whole reservation.
    const reservation = await prisma.reservation.findFirst({
      where: {
        siteId,
        operationalStatus: OP_COMP,
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
      include: { items: true },
    })

    if (reservation) {
      if (reservation.items.length > 1) {
        await prisma.reservation.update({
          where: { id: reservation.id },
          data: { items: { disconnect: [{ id: itemId }] } },
        })
      } else {
        await prisma.reservation.deleteMany({
          where: {
            id: reservation.id,
            siteId,
          },
        })
      }
    }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Hold bed (lightweight same-day hold, no payment) ───────────────────────

/**
 * Place a lightweight floor hold on a bed for today — "pencil someone in".
 * No payment taken. Operationally identical to an inbound reservation:
 * - `status: held` — distinct from paid-in-cash so it's excluded from revenue
 *   but still occupies the bed via BLOCKING_STATUSES (conflict guard will reject
 *   a second hold on the same bed).
 * - `operationalStatus: expected` — renders in the yellow "booked" lane; the
 *   existing check-in / no-show transitions work unchanged.
 * - `paymentAmount: 0`, no `checkedInAt` (the guest isn't present yet).
 * - Today-only: `from` = start of day, `to` = end of day. The cleanup cron
 *   garbage-collects expired holds the same way it cleans up stale walk-ins.
 */
export async function holdBed(
  siteId: string,
  itemId: string,
  accessKey?: string,
  applyToPair: boolean = true,
  guestName?: string,
  notes?: string,
  employeeId?: string,
  until?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const allItemIds = [itemId]
  if (applyToPair) {
    const memberIds = await getGroupMemberIds(itemId)
    for (const mid of memberIds) {
      if (!allItemIds.includes(mid)) allItemIds.push(mid)
    }
  }

  // Load timezone fields for venue-local day bounds.
  const holdSite = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  const holdSiteTz = buildSiteTimezone(holdSite ?? {})
  const stayBounds = resolveStayBounds(holdSiteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds: allItemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_HELD,
    operationalStatus: OP_EXPECTED,
    paymentAmount: 0,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['Sunbed is already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Grouped walk-in: seat an entire multiselect party as ONE reservation ────

/**
 * Create a single walk-in reservation spanning ALL the selected `itemIds`.
 *
 * This is the multiselect analogue of `reserveItem`: instead of one seat (+ pair
 * expansion), the caller supplies the full selection and it is booked atomically
 * under one `Reservation` row.  The `reserveWithConflictGuard` primitive already
 * creates one reservation over an `itemIds[]` array with a `SELECT … FOR UPDATE`
 * lock, so all-or-nothing falls out naturally: a conflict on ANY seat fails the
 * whole group and creates nothing.
 *
 * Decisions (track 011 P1):
 * - No pair expansion (`applyToPair = false` semantics): the UI sends the full
 *   selection; we act on exactly those ids.
 * - `paymentAmount` is the SUM across ALL seats × days, computed from DB prices
 *   only — never a client value (payments.md, no-inline-money guard).
 * - One till line for the whole group (same employeeId on the one reservation).
 */
export async function reserveItems(
  siteId: string,
  itemIds: string[],
  guestName?: string,
  internalNotes?: string,
  accessKey?: string,
  until?: string,
  employeeId?: string,
  recordCashSettlement: boolean = false,
) {
  if (!itemIds || itemIds.length === 0) {
    return { status: 'error', errors: ['No items selected'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Summed paymentAmount across all selected seats from DB prices only.
  const [site, priceRows] = await Promise.all([
    prisma.site.findUnique({
      where: { id: siteId },
      select: { type: true, price: true, timeZone: true, locationLat: true, locationLng: true },
    }),
    prisma.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { price: true } }),
  ])

  // Dates anchored to the venue-local civil day (not the server TZ).
  const siteTz = buildSiteTimezone(site ?? {})
  const stayBounds = resolveStayBounds(siteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds
  const paymentAmount = site?.type === 'paid'
    ? computeWalkInAmount(priceRows, site.price, fromDate, toDate)
    : 0

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: OP_WALKED_IN,
    checkedInAt: new Date(),
    paymentAmount,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: internalNotes?.slice(0, 500) || null,
    ...withRollbackMarker(!recordCashSettlement && site?.type === 'paid' && paymentAmount > 0 ? FRESH_CARD_WALKIN_ROLLBACK : null),
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['One or more selected sunbeds are already reserved for this period'] }
  }

  // Record ONE cash TillEntry for the whole grouped booking — same guard as
  // single-seat reserveItem. Card/QR path MUST NOT record here; free sites
  // always produce paymentAmount=0 so the guard is purely defensive.
  if (recordCashSettlement && site?.type === 'paid' && paymentAmount > 0) {
    await recordSettlement({
      siteId,
      reservationId: result.reservationId,
      employeeId: stampedEmployeeId,
      amount: paymentAmount,
    })
    await issueCashReservationReceipt(result.reservationId)
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', reservationId: result.reservationId }
}

// ─── Grouped hold: pencil in an entire multiselect party as ONE hold ─────────

/**
 * Create a single lightweight floor hold spanning ALL the selected `itemIds`.
 *
 * This is the multiselect analogue of `holdBed`: instead of one seat (+ pair
 * expansion), the full selection is held atomically under one `Reservation` row.
 * All-or-nothing atomicity is provided by `reserveWithConflictGuard`'s
 * `SELECT … FOR UPDATE` transaction over the whole `itemIds` set.
 *
 * Decisions (track 011 P1):
 * - No pair expansion: act on exactly the passed `itemIds`.
 * - `paymentAmount: 0` (hold, no cash taken).
 * - `status: held`, `operationalStatus: expected` — same as singular `holdBed`.
 * - Today-only (`to` = end of day); the cleanup cron garbage-collects expired holds.
 */
export async function holdBeds(
  siteId: string,
  itemIds: string[],
  accessKey?: string,
  guestName?: string,
  notes?: string,
  employeeId?: string,
  until?: string,
) {
  if (!itemIds || itemIds.length === 0) {
    return { status: 'error', errors: ['No items selected'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Load timezone fields for venue-local day bounds.
  const holdBedsSite = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  const holdBedsSiteTz = buildSiteTimezone(holdBedsSite ?? {})
  const stayBounds = resolveStayBounds(holdBedsSiteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_HELD,
    operationalStatus: OP_EXPECTED,
    paymentAmount: 0,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['One or more selected sunbeds are already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Grouped block: take an entire multiselect out of service as ONE reservation ──

/**
 * Create a single blocked (out-of-service) reservation spanning ALL the selected `itemIds`.
 *
 * This is the multiselect analogue of `blockBed`: instead of one seat (+ pair
 * expansion), the full selection is blocked atomically under one `Reservation` row.
 * All-or-nothing atomicity is provided by `reserveWithConflictGuard`'s
 * `SELECT … FOR UPDATE` transaction over the whole `itemIds` set.
 *
 * Decisions (track 011 Block/Comp parity):
 * - No pair expansion: act on exactly the passed `itemIds`.
 * - Same sticky `OUT_OF_SERVICE_TO` sentinel as `blockBed` — block survives rollover.
 * - Conflict on ANY seat → nothing created.
 */
export async function blockBeds(
  siteId: string,
  itemIds: string[],
  notes?: string,
  accessKey?: string,
  employeeId?: string,
) {
  if (!itemIds || itemIds.length === 0) {
    return { status: 'error', errors: ['No items selected'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: fromDate } = await siteTodayBounds(siteId)
  const toDate = OUT_OF_SERVICE_TO

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: 'blocked',
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['One or more selected sunbeds are already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Grouped comp: mark an entire multiselect as complimentary as ONE reservation ──

/**
 * Create a single comp reservation spanning ALL the selected `itemIds`.
 *
 * This is the multiselect analogue of `compBed`: instead of one seat (+ pair
 * expansion), the full selection is comped atomically under one `Reservation` row.
 * All-or-nothing atomicity is provided by `reserveWithConflictGuard`'s
 * `SELECT … FOR UPDATE` transaction over the whole `itemIds` set.
 *
 * Decisions (track 011 Block/Comp parity):
 * - No pair expansion: act on exactly the passed `itemIds`.
 * - Same `isComp: true`, `paymentAmount: 0`, `OP_COMP` semantics as `compBed`.
 * - Today-only (`to` = end of day); same as `compBed`.
 * - Conflict on ANY seat → nothing created.
 */
export async function compBeds(
  siteId: string,
  itemIds: string[],
  accessKey?: string,
  guestName?: string,
  notes?: string,
  employeeId?: string,
  until?: string,
) {
  if (!itemIds || itemIds.length === 0) {
    return { status: 'error', errors: ['No items selected'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Load timezone fields for venue-local day bounds.
  const compBedsSite = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  const compBedsSiteTz = buildSiteTimezone(compBedsSite ?? {})
  const stayBounds = resolveStayBounds(compBedsSiteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  const { from: fromDate, to: toDate } = stayBounds

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  const result = await reserveWithConflictGuard({
    itemIds,
    siteId,
    userId: ownership.userId,
    employeeId: stampedEmployeeId,
    type: 'days',
    from: fromDate,
    to: toDate,
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: OP_COMP,
    isComp: true,
    paymentAmount: 0,
    guestName: guestName?.slice(0, 200) || null,
    internalNotes: notes?.slice(0, 500) || null,
  })

  if (result.outcome === 'conflict') {
    return { status: 'error', errors: ['One or more selected sunbeds are already occupied or blocked'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Convert hold to walk-in (held guest arrives — collect cash) ────────────

/**
 * Convert a staff hold to a paid walk-in IN PLACE.
 *
 * When a held guest arrives the operator taps "Rent" in the Held panel.
 * This updates the existing reservation row to status=paid-in-cash,
 * operationalStatus=walked-in, checkedInAt=now.
 *
 * `until` extends the stay across multiple days. A hold only covers TODAY, so
 * extending past today requires a race-safe availability re-check: we run the
 * find + conflict-check + update atomically in a $transaction with a FOR UPDATE
 * lock on the item rows (mirroring reserveWithConflictGuard). Today-only
 * conversions skip the transaction — the hold already occupies the seat.
 *
 * guestName is updated only when a non-empty value is supplied (preserves the
 * hold's existing guestName when the caller passes nothing).
 */
export async function convertHoldToWalkIn(
  siteId: string,
  itemId: string,
  accessKey?: string,
  guestName?: string,
  until?: string,
  employeeId?: string,
  applyToGroup: boolean = true,
  splitItemIds?: string[],
  recordCashSettlement: boolean = false,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Load site including timezone fields for venue-local day bounds.
  // The conversion turns a free hold into a paid cash walk-in, so it must record
  // the € for the till (else the converted seat undercounts) and attribute it to
  // the worker who collected. Price from DB only (payments.md); free site → 0.
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { type: true, price: true, timeZone: true, locationLat: true, locationLng: true },
  })
  const convertSiteTz = buildSiteTimezone(site ?? {})
  const { start: todayStart, end: todayEnd } = siteDayBounds(convertSiteTz)

  // Validate and compute the end date (same rules as reserveItem). The hold's
  // original `from` is preserved (the reservation lookups above already have
  // it) — only `to` comes from the shared resolver.
  const stayBounds = resolveStayBounds(convertSiteTz, until)
  if ('error' in stayBounds) return { status: 'error', errors: [stayBounds.error] }
  let toDate = stayBounds.to
  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)
  // A CARD conversion on a paid site carries a rollback marker (cash conversions settle at once).
  const cardOnPaidSite = !recordCashSettlement && site?.type === 'paid'

  const updateData = {
    status: RESERVATION_PAID_IN_CASH,
    operationalStatus: OP_WALKED_IN,
    checkedInAt: new Date(),
    to: toDate,
    ...(stampedEmployeeId ? { employeeId: stampedEmployeeId } : {}),
    ...(guestName && guestName.trim() ? { guestName: guestName.trim().slice(0, 200) } : {}),
  }

  if (until && toDate > todayEnd) {
    // Extending beyond today: re-check availability atomically.
    // The hold occupies today only; the extended days are open → a concurrent
    // booking on those days must be blocked before we widen the `to` date.
    const result = await prisma.$transaction(async (tx) => {
      // Step 1: Find the held reservation + its connected items.
      const hold = await tx.reservation.findFirst({
        where: {
          siteId,
          status: RESERVATION_HELD,
          from: { lte: todayEnd },
          to: { gte: todayStart },
          items: { some: { id: itemId } },
        },
        select: {
          id: true,
          from: true,
          to: true,
          checkedInAt: true,
          paymentAmount: true,
          guestName: true,
          employeeId: true,
          items: { select: { id: true, price: true } },
        },
      })

      if (!hold) {
        return { outcome: 'not_found' as const }
      }

      // Subset split path: hold has more items than the split set and caller chose
      // Seat scope (applyToGroup=false). Disconnect the subset from the hold (hold
      // stays held, paymentAmount stays 0) and create ONE new walk-in for the subset.
      // splitItemIds ?? [itemId] → single-seat when no bulk set provided; multi-seat
      // when bulkRent passes a subset of selected ids from a grouped hold.
      const splitSet = (splitItemIds ?? [itemId]).filter((id) =>
        hold.items.some((i) => i.id === id),
      )
      if (!applyToGroup && hold.items.length > splitSet.length && splitSet.length > 0) {
        const splitSetItems = hold.items.filter((i) => splitSet.includes(i.id))
        const perSubsetAmount = site?.type === 'paid'
          ? computeWalkInAmount(splitSetItems, site.price, todayStart, toDate)
          : 0

        // Re-check availability for the split seats on the extended days before creating —
        // the hold covers today only; the extra days could have a concurrent booking.
        await tx.$queryRaw`
          SELECT id FROM "InventoryItem"
          WHERE id = ANY(${splitSet}::text[])
          FOR UPDATE
        `
        const conflict = await tx.reservation.findFirst({
          where: {
            siteId,
            status: { in: BLOCKING_STATUSES as string[] },
            operationalStatus: { notIn: [OP_NO_SHOW, OP_DEPARTED] as string[] },
            from: { lte: toDate },
            to: { gte: todayStart },
            items: { some: { id: { in: splitSet } } },
            id: { not: hold.id },
          },
          select: { id: true },
        })
        if (conflict) {
          return { outcome: 'conflict' as const }
        }

        // Disconnect the subset from the hold; hold keeps its remaining items + held status.
        await tx.reservation.update({
          where: { id: hold.id },
          data: { items: { disconnect: splitSet.map((id) => ({ id })) } },
        })
        // Create ONE new walk-in for the whole subset.
        const newSplitRes = await tx.reservation.create({
          data: {
            siteId,
            userId: ownership.userId,
            type: 'days',
            status: RESERVATION_PAID_IN_CASH,
            operationalStatus: OP_WALKED_IN,
            checkedInAt: new Date(),
            from: hold.from ?? todayStart,
            to: toDate,
            paymentAmount: perSubsetAmount,
            ...(stampedEmployeeId ? { employeeId: stampedEmployeeId } : {}),
            ...(guestName && guestName.trim() ? { guestName: guestName.trim().slice(0, 200) } : {}),
            // Card split off a hold: a failed collect merges the seats back into the hold.
            ...withRollbackMarker(cardOnPaidSite && perSubsetAmount > 0 ? mergeIntoHoldMarker(hold.id) : null),
            items: { connect: splitSet.map((id) => ({ id })) },
          },
        })
        return { outcome: 'split' as const, reservationId: newSplitRes.id, amount: perSubsetAmount }
      }

      const allItemIds = hold.items.map((i) => i.id)
      const paymentAmount = site?.type === 'paid'
        ? computeWalkInAmount(hold.items, site.price, todayStart, toDate)
        : 0

      // Step 2: Lock those InventoryItem rows FOR UPDATE so concurrent reservations
      // for the same beds in the extended range are serialized behind this tx.
      if (allItemIds.length > 0) {
        await tx.$queryRaw`
          SELECT id FROM "InventoryItem"
          WHERE id = ANY(${allItemIds}::text[])
          FOR UPDATE
        `
      }

      // Step 3: Check for any OTHER blocking reservation overlapping
      // [todayStart, toDate] on those items, excluding this hold itself.
      const conflict = await tx.reservation.findFirst({
        where: {
          siteId,
          status: { in: BLOCKING_STATUSES as string[] },
          operationalStatus: { notIn: [OP_NO_SHOW, OP_DEPARTED] as string[] },
          from: { lte: toDate },
          to: { gte: todayStart },
          items: { some: { id: { in: allItemIds } } },
          id: { not: hold.id },
        },
        select: { id: true },
      })

      if (conflict) {
        return { outcome: 'conflict' as const }
      }

      // Step 4: Update in place — extend the hold and convert it to a walk-in.
      await tx.reservation.update({
        where: { id: hold.id },
        data: {
          ...updateData,
          paymentAmount,
          // Card conversion in place: a failed collect restores the hold exactly as it was.
          ...withRollbackMarker(cardOnPaidSite && paymentAmount > 0 ? restoreHoldMarker(hold) : null),
        },
      })

      return { outcome: 'updated' as const, reservationId: hold.id, amount: paymentAmount }
    })

    if (result.outcome === 'not_found') {
      return { status: 'error', errors: ['No held reservation found to convert'] }
    }
    if (result.outcome === 'conflict') {
      return { status: 'error', errors: ['Seat is already reserved for part of this period'] }
    }

    if (result.outcome === 'updated') await syncConvertedDayRow(result.reservationId, site, updateData.checkedInAt)

    // Record cash till entry for the extended paths (split or in-place update).
    // result.reservationId and result.amount are present on both 'split' and 'updated'.
    if (
      recordCashSettlement &&
      site?.type === 'paid' &&
      'amount' in result &&
      result.amount > 0
    ) {
      await recordSettlement({
        siteId,
        reservationId: result.reservationId,
        employeeId: stampedEmployeeId,
        amount: result.amount,
      })
      await issueCashReservationReceipt(result.reservationId)
    }

    revalidatePath(`/sites/${siteId}/manage`)
    return { status: 'ok', reservationId: result.reservationId }
  } else {
    // Today-only conversion: the hold already occupies the seat — no conflict
    // re-check needed. Simple find + update outside a transaction (or a split).
    const reservation = await prisma.reservation.findFirst({
      where: {
        siteId,
        status: RESERVATION_HELD,
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
      select: { id: true, from: true, to: true, checkedInAt: true, paymentAmount: true, guestName: true, employeeId: true, items: { select: { id: true, price: true } } },
    })

    if (!reservation) {
      return { status: 'error', errors: ['No held reservation found to convert'] }
    }

    // Subset split path: hold has more items than the split set and caller chose
    // Seat scope (applyToGroup=false). The hold already covers today for all seats,
    // so no conflict re-check needed — disconnecting and re-connecting are safe.
    // splitItemIds ?? [itemId] → single-seat fallback; multi-seat when bulk passes a set.
    // Compute splitSet lazily inside the guard so tests that mock findFirst without
    // `items` don't crash when applyToGroup=true (items never accessed on that path).
    const splitSet = !applyToGroup && reservation.items
      ? (splitItemIds ?? [itemId]).filter((id) => reservation.items.some((i) => i.id === id))
      : []
    if (!applyToGroup && reservation.items && reservation.items.length > splitSet.length && splitSet.length > 0) {
      const splitSetItems = reservation.items.filter((i) => splitSet.includes(i.id))
      const perSubsetAmount = site?.type === 'paid'
        ? computeWalkInAmount(splitSetItems, site.price, todayStart, toDate)
        : 0

      const [, newTodaySplitRes] = await prisma.$transaction([
        prisma.reservation.update({
          where: { id: reservation.id },
          data: { items: { disconnect: splitSet.map((id) => ({ id })) } },
        }),
        prisma.reservation.create({
          data: {
            siteId,
            userId: ownership.userId,
            type: 'days',
            status: RESERVATION_PAID_IN_CASH,
            operationalStatus: OP_WALKED_IN,
            checkedInAt: new Date(),
            from: reservation.from ?? todayStart,
            to: toDate,
            paymentAmount: perSubsetAmount,
            ...(stampedEmployeeId ? { employeeId: stampedEmployeeId } : {}),
            ...(guestName && guestName.trim() ? { guestName: guestName.trim().slice(0, 200) } : {}),
            ...withRollbackMarker(cardOnPaidSite && perSubsetAmount > 0 ? mergeIntoHoldMarker(reservation.id) : null),
            items: { connect: splitSet.map((id) => ({ id })) },
          },
        }),
      ])

      if (recordCashSettlement && site?.type === 'paid' && perSubsetAmount > 0) {
        await recordSettlement({
          siteId,
          reservationId: newTodaySplitRes.id,
          employeeId: stampedEmployeeId,
          amount: perSubsetAmount,
        })
        await issueCashReservationReceipt(newTodaySplitRes.id)
      }

      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', reservationId: newTodaySplitRes.id }
    } else {
      // Whole-hold conversion (single-item hold OR Group scope): update in place.
      const paymentAmount = site?.type === 'paid'
        ? computeWalkInAmount(reservation.items, site.price, todayStart, toDate)
        : 0

      await prisma.reservation.update({
        where: { id: reservation.id },
        data: {
          ...updateData,
          paymentAmount,
          ...withRollbackMarker(cardOnPaidSite && paymentAmount > 0 ? restoreHoldMarker(reservation) : null),
        },
      })
      await syncConvertedDayRow(reservation.id, site, updateData.checkedInAt)

      if (recordCashSettlement && site?.type === 'paid' && paymentAmount > 0) {
        await recordSettlement({
          siteId,
          reservationId: reservation.id,
          employeeId: stampedEmployeeId,
          amount: paymentAmount,
        })
        await issueCashReservationReceipt(reservation.id)
      }

      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', reservationId: reservation.id }
    }
  }
}

// ─── Refund reservation (manual, any online provider) ────────────────────────────────────

/**
 * Resolve the PartnerAccount.userId that owns a site's payment-provider account.
 * (`PartnerAccount.userId` === the site owner's User id.) Returns null when the
 * site has no connected partner account.
 */
async function resolvePartnerAccountId(siteId: string): Promise<string | null> {
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { user: { select: { partnerAccount: { select: { userId: true } } } } },
  })
  return site?.user?.partnerAccount?.userId ?? null
}

/**
 * Issue a refund for a paid online/QR reservation, in place — WITHOUT freeing the
 * bed. The booking stays `complete` (the seat is still occupied) and only the
 * durable `refundedAt` marker is stamped. Freeing the seat is the separate
 * `cancelReservation` step; once refunded it terminates the booking as REFUNDED.
 *
 * Decoupling refund from cancel lets staff issue the money-back manually from the
 * cancel confirmation dialog and see it confirmed before committing the cancel.
 *
 * Idempotent: a reservation already carrying `refundedAt` returns ok without
 * calling the provider again (guards against a double refund on re-tap / re-open).
 */
export async function refundReservation(
  siteId: string,
  itemId: string,
  accessKey?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  const reservation = await prisma.reservation.findFirst({
    where: {
      siteId,
      status: RESERVATION_COMPLETE,
      from: { lte: todayEnd },
      to: { gte: todayStart },
      items: { some: { id: itemId } },
    },
    select: { id: true, paymentRef: true, refundedAt: true },
  })

  if (!reservation) {
    return { status: 'error', errors: ['No paid reservation found to refund'] }
  }
  // Idempotent: already refunded → no second provider call.
  if (reservation.refundedAt) return { status: 'ok' }

  const partnerAccountId = await resolvePartnerAccountId(siteId)
  // The reservation id is what a Viva terminal refund resolves its sale from (refund.ts).
  const result = await issueReservationRefund(reservation.paymentRef, partnerAccountId, { reservationId: reservation.id })
  if (result.status === 'error') {
    // `needsReconnect` lets the UI offer the Mollie re-consent ("Enable refunds")
    // action for a missing-permission (403) failure, vs a plain retry for transient ones.
    // Mollie only: that action deep-links to /api/mollie/authorize, which can't fix a Stripe 403
    // (that error's message already says to check the venue's Stripe connection).
    return {
      status: 'error',
      errors: [result.error],
      needsReconnect: result.reason === 'permission' && providerFromRef(reservation.paymentRef) === 'mollie',
    }
  }

  await prisma.reservation.update({
    where: { id: reservation.id },
    data: { refundedAt: new Date() },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Cancel reservation (partner-side) ──────────────────────────────────────

/**
 * Cancel a paid online/QR reservation and free the bed.
 *
 * Cancel no longer issues a refund itself — refunding is the separate, manual
 * `refundReservation` action surfaced in the cancel confirmation dialog. Cancel
 * only frees the seat: the terminal status reflects whether a refund was already
 * issued (REFUNDED when `refundedAt` is set, otherwise CANCELED).
 *
 * The reservation row is KEPT for audit; it is never deleted. Idempotent: if the
 * reservation is already in a terminal CANCELED/REFUNDED state, returns ok.
 *
 * Cancel is whole-reservation by design: updating the status row covers all items
 * in the booking regardless of how many seats the reservation spans.
 */
export async function cancelReservation(
  siteId: string,
  itemId: string,
  accessKey?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  // Find the active paid reservation for this item (overlap-with-today semantics
  // so multi-day consumer bookings that started before today are matched correctly).
  const reservation = await prisma.reservation.findFirst({
    where: {
      siteId,
      status: RESERVATION_COMPLETE,
      from: { lte: todayEnd },
      to: { gte: todayStart },
      items: { some: { id: itemId } },
    },
    select: { id: true, refundedAt: true },
  })

  if (!reservation) {
    // Idempotent: if already terminal (canceled or refunded), return ok
    const alreadyTerminal = await prisma.reservation.findFirst({
      where: {
        siteId,
        status: { in: [RESERVATION_CANCELED, RESERVATION_REFUNDED] },
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
      select: { id: true },
    })
    if (alreadyTerminal) return { status: 'ok' }
    return { status: 'error', errors: ['No active reservation found to cancel'] }
  }

  // A refund issued earlier (via refundReservation) sets refundedAt — reflect that
  // in the terminal status so the booking reads as REFUNDED, not merely CANCELED.
  const finalStatus = reservation.refundedAt ? RESERVATION_REFUNDED : RESERVATION_CANCELED

  await prisma.reservation.update({
    where: { id: reservation.id },
    data: { status: finalStatus },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Release hold (lightweight floor hold, no payment) ──────────────────────

/**
 * Release a staff hold (status=held) and free the bed.
 * Mirrors `unblockBed` but targets RESERVATION_HELD status.
 * No payment involved — just deletes the hold record.
 */
export async function releaseHold(siteId: string, itemId: string, accessKey?: string, applyToPair: boolean = true) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)

  if (applyToPair) {
    // Pair mode: delete the whole hold reservation (frees both seats).
    // Overlap-with-today (from<=todayEnd && to>=todayStart), not containment:
    // a multi-day hold (to>todayEnd, from the "save hold period" picker) still
    // covers today and must be releasable. Combined with the venue-local
    // todayStart/todayEnd above, this is what makes releaseHold actually match
    // in production (server UTC, venue in another TZ).
    await prisma.reservation.deleteMany({
      where: {
        siteId,
        status: RESERVATION_HELD,
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
    })
  } else {
    // Single-seat mode: if the hold reservation has >1 item, disconnect just
    // this seat (the partner stays held); otherwise delete the whole reservation.
    const reservation = await prisma.reservation.findFirst({
      where: {
        siteId,
        status: RESERVATION_HELD,
        from: { lte: todayEnd },
        to: { gte: todayStart },
        items: { some: { id: itemId } },
      },
      include: { items: true },
    })

    if (reservation) {
      if (reservation.items.length > 1) {
        await prisma.reservation.update({
          where: { id: reservation.id },
          data: { items: { disconnect: [{ id: itemId }] } },
        })
      } else {
        await prisma.reservation.deleteMany({
          where: { id: reservation.id, siteId },
        })
      }
    }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Collect payment (QR → the venue's provider) for a walk-in ────────────────────────────

const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE === 'true'

/**
 * Amount owed for a walk-in's chairs, computed from DB prices only (never a
 * client value — payments.md). Mirrors the consumer calc in
 * apps/user/app/(app)/sites/[id]/actions.ts: per-seat price (item.price ?? site.price)
 * summed across the reservation's items, times the number of days in [from, to].
 */
function computeWalkInAmount(
  items: { price: number | null }[],
  sitePrice: number | null,
  from: Date,
  to: Date,
): number {
  const days = Math.max(1, Math.round((to.getTime() - from.getTime()) / (1000 * 60 * 60 * 24)))
  const perDay = items.reduce((sum, it) => sum + ((it.price ?? null) || sitePrice || 0), 0)
  return perDay * days
}

// ─── Settle reservation (record cash taken at the till) ─────────────────────

/**
 * Record cash collected for a walk-in reservation: writes a non-voided `TillEntry`
 * that immediately contributes to the worker's open till. This is the CASH
 * counterpart to the card-based `collectReservationPayment` flow.
 *
 * The amount is staff-entered (prefilled from the DB price in the UI, but the
 * operator may adjust for rounding, discounts, or partial payments). It must be
 * a positive finite number not exceeding 100,000.
 *
 * Preconditions checked:
 *   - Reservation exists and belongs to this site.
 *   - Reservation is an offline cash walk-in: status === paid-in-cash AND
 *     operationalStatus is walked-in or expected (multiday between-day leg).
 *   - Amount is a finite number > 0 and <= 100000.
 *
 * No invoice is created — cash settlements are till-only (Settle vs Collect).
 *
 * NO UI CALLS THIS since 2026-12-17 (the Settle / Collect payment view was removed: a card payment
 * that fails now rolls the seat back instead of leaving an unpaid occupied walk-in). Kept, with its
 * RPC + gated-action entries, for older mobile builds and for legacy (unmarked) unsettled walk-ins.
 */
export async function settleReservation(
  siteId: string,
  reservationId: string,
  amount: number,
  accessKey?: string,
  employeeId?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }
  const gated = await paymentsGateError('cash', { siteId })
  if (gated) return { status: 'error', errors: [gated] }

  // Amount validation: staff-entered cash, editable in the UI.
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
    return { status: 'error', errors: ['Amount must be a positive number up to 100,000'] }
  }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: {
      siteId: true,
      status: true,
      operationalStatus: true,
    },
  })

  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  // Only offline cash walk-ins can be settled this way. Operational status may be
  // walked-in (guest currently seated) or expected (multiday between-day leg).
  if (reservation.status !== RESERVATION_PAID_IN_CASH) {
    return { status: 'error', errors: ['Only cash walk-in reservations can be settled'] }
  }
  if (!([OP_WALKED_IN, OP_EXPECTED] as string[]).includes(reservation.operationalStatus)) {
    return { status: 'error', errors: [`Cannot settle a reservation in state: ${reservation.operationalStatus}`] }
  }

  const stampedEmployeeId = await resolveEmployeeId(employeeId, ownership.userId)

  await recordSettlement({
    siteId,
    reservationId,
    employeeId: stampedEmployeeId,
    amount,
  })
  await issueCashReservationReceipt(reservationId)

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

/** Shown when a staff card payment could not start and the seating was rolled back. */
const PAYMENT_DID_NOT_GO_THROUGH = "Payment didn't go through"

/** How the operator wants to collect. Omitted / `{method:'qr'}` = QR checkout on the venue's provider. */
export type CollectChoice =
  | { method?: 'qr' }
  | { method: 'card'; terminalId?: string }
  | { method: 'tap-to-pay' }

/** Everything the Stripe Terminal SDK needs to take the tap (no secret keys). */
export interface TapToPayIntent {
  paymentIntentId: string
  clientSecret: string
  stripeAccount: string
  locationId: string
  currency: string
}

/**
 * Begin collecting an online payment (QR, on the venue's effective provider — Mollie or
 * Stripe) for an existing cash walk-in.
 *
 * MIGRATED onto the state machine (track 018 P4 slice e): the action verifies
 * ownership + builds the app-level URLs; `collect.start` executes the contract
 * — amount from DB prices, anonId minted by the MACHINE (the redirect URL
 * embeds it, so the action passes a builder), demo ref or provider checkout, and a
 * provider failure reverts to the unsettled cash walk-in. A SETTLED walk-in is
 * a machine reject cell (D6 closed at the action level — no UI-only gate).
 */
export async function collectReservationPayment(
  siteId: string,
  reservationId: string,
  accessKey?: string,
  opts?: CollectChoice,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }
  const gated = await paymentsGateError('card-present', { siteId })
  if (gated) return { status: 'error', errors: [gated] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  if (opts?.method === 'tap-to-pay') {
    // Stripe Tap to Pay (track 028): the site's EFFECTIVE provider must be stripe
    // and the venue's country must support phone-as-terminal. Checked before the
    // machine so a mismatch never flips the reservation to processing.
    const [site, account] = await Promise.all([
      prisma.site.findUnique({ where: { id: siteId }, select: { paymentProvider: true } }),
      prisma.partnerAccount.findUnique({
        where: { userId: ownership.userId },
        select: { country: true },
      }),
    ])
    if (
      site?.paymentProvider !== 'stripe' ||
      availabilityFor('stripe', account?.country).cardPresent !== 'tap-to-pay'
    ) {
      return { status: 'error', errors: ['Tap to Pay is not available for this venue'] }
    }

    const tapResult = await applyTransition(reservationId, 'collect.start', {
      collect: { method: 'tap-to-pay', demo: DEMO_MODE },
    })
    if (tapResult.outcome === 'effect-failed') {
      if (tapResult.rolledBack) {
        revalidatePath(`/sites/${siteId}/manage`)
        return { status: 'error', errors: [PAYMENT_DID_NOT_GO_THROUGH], rolledBack: true as const }
      }
      return { status: 'error', errors: ['Could not start Tap to Pay. Please try again.'] }
    }
    if (tapResult.outcome !== 'applied') {
      return { status: 'error', errors: ['Payment can only be collected for an unsettled walk-in'] }
    }
    revalidatePath(`/sites/${siteId}/manage`)
    const tapData = tapResult.data ?? {}
    if (tapData.demo) {
      return { status: 'ok', amount: tapData.amount as number, ...guestFeeFields(tapData), demo: true }
    }
    return {
      status: 'ok',
      amount: tapData.amount as number,
      ...guestFeeFields(tapData),
      tapToPay: tapData.tapToPay as TapToPayIntent,
    }
  }

  const isCard = opts?.method === 'card'
  if (isCard && !opts.terminalId) {
    return { status: 'error', errors: ['A terminal is required to collect by card'] }
  }

  // The consumer-app redirect/webhook precondition only applies to the QR
  // (provider checkout) path — card-present never sends the guest's browser
  // anywhere, so it has no CONSUMER_APP_URL dependency.
  const consumerAppUrl = process.env.CONSUMER_APP_URL
  if (!isCard && !DEMO_MODE && !consumerAppUrl) {
    return { status: 'error', errors: ['Online payments are not configured (CONSUMER_APP_URL)'] }
  }

  const result = await applyTransition(reservationId, 'collect.start', {
    collect: isCard
      ? { demo: DEMO_MODE, method: 'card', terminalId: opts.terminalId }
      : {
          demo: DEMO_MODE,
          buildRedirectUrl: (anonId) =>
            new URL(
              `/payment/complete?reservationId=${reservationId}&anonId=${anonId}`,
              consumerAppUrl!,
            ).toString(),
          // Only Mollie takes a per-payment webhook URL (the machine picks the provider).
          webhookUrl: consumerAppUrl
            ? new URL('/api/webhooks/mollie', consumerAppUrl).toString()
            : undefined,
          consumerAppUrl,
        },
  })

  if (result.outcome === 'effect-failed') {
    if (result.rolledBack) {
      // A marked card walk-in was undone (seat free / hold back): tell the floor so it returns to
      // the seat's previous view instead of showing an occupied unpaid walk-in.
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'error', errors: [PAYMENT_DID_NOT_GO_THROUGH], rolledBack: true as const }
    }
    return { status: 'error', errors: [result.error] }
  }
  if (result.outcome !== 'applied') {
    return { status: 'error', errors: ['Payment can only be collected for an unsettled walk-in'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  const data = result.data ?? {}
  const fee = guestFeeFields(data)
  if (data.demo) return { status: 'ok', amount: data.amount as number, ...fee, demo: true }
  if (data.card) return { status: 'ok', amount: data.amount as number, ...fee, card: true }
  return { status: 'ok', amount: data.amount as number, ...fee, checkoutUrl: data.checkoutUrl as string }
}

/**
 * Stripe Terminal connection token for the venue's connected account (Tap to Pay).
 * Same token-or-session gate as the collect actions. Returns the short-lived
 * connection-token `secret` + the site's Terminal Location id — never a secret key.
 */
export async function getStripeConnectionToken(
  siteId: string,
  accessKey?: string,
): Promise<{ status: 'ok'; secret: string; locationId: string } | { status: 'error'; errors: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const [site, account] = await Promise.all([
    prisma.site.findUnique({
      where: { id: siteId },
      select: { id: true, name: true, stripeTerminalLocationId: true },
    }),
    prisma.partnerAccount.findUnique({
      where: { userId: ownership.userId },
      select: {
        stripeConnectAccountId: true,
        stripeConnectChargesEnabled: true,
        address: true,
        city: true,
        postalCode: true,
        taxRegion: true,
        country: true,
      },
    }),
  ])
  if (!site) return { status: 'error', errors: ['Site not found'] }
  if (!account?.stripeConnectAccountId || !account.stripeConnectChargesEnabled) {
    return { status: 'error', errors: ['Stripe is not connected for this venue'] }
  }

  try {
    const country =
      account.country && account.country.length === 2 ? account.country.toUpperCase() : 'FI'
    const locationId = await ensureTerminalLocation(
      {
        id: site.id,
        name: site.name,
        stripeTerminalLocationId: site.stripeTerminalLocationId ?? null,
        address: account.address,
        city: account.city,
        postalCode: account.postalCode,
        taxRegion: account.taxRegion,
        country,
      },
      account.stripeConnectAccountId,
    )
    const secret = await createConnectionToken(account.stripeConnectAccountId, locationId)
    return { status: 'ok', secret, locationId }
  } catch (e) {
    console.error('getStripeConnectionToken failed', e)
    return { status: 'error', errors: ['Could not start Tap to Pay. Please try again.'] }
  }
}

/**
 * Poll the live payment status of a walk-in collection (the manage screen calls
 * this on an interval while the QR is shown). Reads the webhook-updated status
 * and, as a fallback, re-verifies with the venue's provider via the shared payment core: a
 * confirmed payment is finalized (idempotent invoices, status → complete); a
 * failed/expired one reverts via the machine's `pay.fail` row — the walk-in
 * (and the bed) survive as unsettled cash.
 */
export async function getCollectStatus(
  siteId: string,
  reservationId: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, status: true, paymentRef: true },
  })
  // A failed collect on a fresh card walk-in DELETES the row (founder 2026-12-17), so "gone" is the
  // normal outcome. A row of ANOTHER site answers identically (the ownership check above already
  // ran): a missing row must never tell a caller whether an id exists elsewhere.
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'ok', paymentStatus: 'failed' as const, rolledBack: true as const }
  }

  if (reservation.status === RESERVATION_COMPLETE) {
    return { status: 'ok', paymentStatus: 'complete' as const }
  }

  if (reservation.status === RESERVATION_PROCESSING && reservation.paymentRef) {
    // Shared with the card-present recovery sweep (lib/collect-settle.ts): a failure reverts the
    // walk-in bound to THIS ref, so a late outcome of an old attempt cannot wipe a newer one.
    const outcome = await reverifyCollectingReservation(reservationId, reservation.paymentRef)
    if (outcome === 'complete') {
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', paymentStatus: 'complete' as const }
    }
    if (outcome === 'rolled-back') {
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', paymentStatus: 'failed' as const, rolledBack: true as const }
    }
    if (outcome === 'reverted') {
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', paymentStatus: 'failed' as const }
    }
    if (outcome === 'changed') {
      // The machine refused (stale ref / concurrent change): someone else moved the row first.
      // Not an error for the staff — report whatever it is now (gone = rolled back by the winner).
      const now = await prisma.reservation.findUnique({
        where: { id: reservationId },
        select: { status: true, paymentRef: true },
      })
      revalidatePath(`/sites/${siteId}/manage`)
      if (!now) return { status: 'ok', paymentStatus: 'failed' as const, rolledBack: true as const }
      if (now?.status === RESERVATION_COMPLETE) return { status: 'ok', paymentStatus: 'complete' as const }
      if (now?.status === RESERVATION_PROCESSING && now.paymentRef) {
        return { status: 'ok', paymentStatus: 'processing' as const }
      }
      return { status: 'ok', paymentStatus: 'cash' as const }
    }
    return { status: 'ok', paymentStatus: 'processing' as const }
  }

  return { status: 'ok', paymentStatus: 'cash' as const }
}

/**
 * Abandon an in-flight collection (operator closed the QR before the beachgoer
 * paid). MIGRATED onto the machine's `collect.abandon` (track 018 D5 fix):
 * reverify once (a paid race resolves as pay.confirm → 'complete'), cancel at
 * the provider, and REVERT to the unsettled cash walk-in. The bed is NEVER
 * deleted or freed by an abandon — a payment event only touches the payment
 * axis; freeing is an explicit staff Unreserve. Idempotent / no-op for a
 * reservation that isn't mid-collection.
 */
export async function cancelCollection(
  siteId: string,
  reservationId: string,
  accessKey?: string,
  opts?: { terminalId?: string },
): Promise<
  | { status: 'ok'; paymentStatus: 'complete' | 'processing' | 'rolled-back' | 'cash' }
  | { status: 'error'; errors: string[] }
> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, status: true, paymentRef: true, collectRollback: true },
  })
  // Already gone = already rolled back (idempotent; a fresh card walk-in's failed collect deletes
  // the row). A row of another site answers the same, so a missing row is no existence oracle.
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'ok', paymentStatus: 'rolled-back' }
  }

  // A MARKED card walk-in whose collect never started (staff closed the method chooser): undo it.
  if (reservation.status === RESERVATION_PAID_IN_CASH && reservation.collectRollback) {
    const res = await rollbackCollectWalkIn(reservationId, { terminalId: opts?.terminalId })
    revalidatePath(`/sites/${siteId}/manage`)
    switch (res.status) {
      case 'rolled-back':
      case 'gone':
        return { status: 'ok', paymentStatus: 'rolled-back' }
      case 'confirmed':
        return { status: 'ok', paymentStatus: 'complete' }
      case 'processing':
        return { status: 'ok', paymentStatus: 'processing' }
      default:
        return { status: 'ok', paymentStatus: 'cash' }
    }
  }

  // Only a processing collection is abandonable. Anything else (already
  // complete, already cash) is a no-op success.
  if (reservation.status !== RESERVATION_PROCESSING) {
    return {
      status: 'ok',
      paymentStatus: reservation.status === RESERVATION_COMPLETE ? 'complete' as const : 'cash' as const,
    }
  }

  const result = await applyTransition(reservationId, 'collect.abandon', {
    collect: { terminalId: opts?.terminalId },
    // Bind the abandon to the attempt the staff is looking at (track 036 G3).
    ...(reservation.paymentRef ? { ref: reservation.paymentRef } : {}),
  })
  if (result.outcome === 'not_found') {
    return { status: 'ok', paymentStatus: 'rolled-back' }
  }
  if (result.outcome === 'rejected' && (result.reason === 'stale ref' || result.reason === 'concurrent change')) {
    // Someone else moved the row first (a newer attempt, a webhook): a no-op re-read, not an error.
    const now = await prisma.reservation.findUnique({
      where: { id: reservationId },
      select: { status: true, paymentRef: true },
    })
    revalidatePath(`/sites/${siteId}/manage`)
    return {
      status: 'ok',
      paymentStatus: !now
        ? 'rolled-back'
        : now.status === RESERVATION_COMPLETE
          ? 'complete'
          : now.status === RESERVATION_PROCESSING && now.paymentRef
            ? 'processing'
            : 'cash',
    }
  }
  if (result.outcome !== 'applied') {
    return { status: 'error', errors: ['Could not abandon the collection'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  // A card abort that raced the terminal's card read (or is still mid-tap)
  // resolves neither cash nor complete — the modal keeps polling instead of
  // closing (reservation-machine-apply.ts runCollectAbandonCard). A MARKED card walk-in comes back
  // 'rolled-back' (seat free / hold restored).
  return {
    status: 'ok',
    paymentStatus: (result.data?.paymentStatus ?? 'cash') as 'complete' | 'cash' | 'processing' | 'rolled-back',
  }
}

// ─── Split one seat off a multi-seat walk-in (Seat-collect primitive) ────────

/**
 * Peel a single seat from a multi-seat cash walk-in into its own reservation,
 * so the Collect Payment QR can target that one seat independently.
 *
 * MIGRATED onto the state machine (track 018 P4): this is the table's
 * `split.subset` — seats, paymentAmount, AND till evidence partition together
 * into a lineage row (splitFromId), so a settled seat stays settled after the
 * split (B1c fix) and the collect guard sees the truth. Only cash walk-ins in
 * walked-in state with >1 seats are splittable (table pre-state); online
 * complete / QR-collected are reject cells.
 *
 * NO UI CALLS THIS since 2026-12-17 (it only existed to collect one seat of an occupied walk-in).
 * Kept, with its RPC + gated-action entries, for older mobile builds.
 */
export async function splitWalkInSeat(
  siteId: string,
  reservationId: string,
  itemId: string,
  accessKey?: string,
): Promise<{ status: 'ok'; reservationId: string } | { status: 'error'; errors: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true },
  })
  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  const result = await applyTransition(reservationId, 'split.subset', { itemIds: [itemId] })
  if (result.outcome !== 'applied' || !result.newReservationId) {
    return { status: 'error', errors: ['Can only split a seat off a multi-seat cash walk-in'] }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', reservationId: result.newReservationId }
}

// ─── Collect payment (QR → the venue's provider) for a cash walk-in rental ──

/**
 * Begin collecting an online payment for one or more cash walk-in rental
 * bookings, on the venue's effective provider (Mollie or Stripe — the data layer
 * picks the rail). A single walk-in session may create several bookings (one per
 * distinct rental item); all of them are settled under one payment so the QR
 * encodes a single `checkoutUrl` and the shared `paymentRef` finalises the whole
 * group at once.
 *
 * `startRentalCollect` (`@repo/data/collect`) owns the rest: site / status
 * validation, the anonId receipt capability, the amount (the sum of the
 * bookings' persisted `paymentAmount`, never recomputed here), the guest-fee
 * snapshot, the demo ref, and reverting the whole group to `paid-in-cash` on a
 * provider failure. This action adds ownership, the plan gate and the app URLs.
 * `in_progress` (another request owns the live payment) leaves everything alone.
 */
export async function collectRentalPayment(
  siteId: string,
  bookingIds: string[],
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }
  const gated = await paymentsGateError('card-present', { siteId })
  if (gated) return { status: 'error', errors: [gated] }

  if (bookingIds.length === 0) {
    return { status: 'error', errors: ['No rental bookings specified'] }
  }

  const consumerAppUrl = process.env.CONSUMER_APP_URL
  const result = await startRentalCollect({
    siteId,
    bookingIds,
    demo: DEMO_MODE,
    consumerAppUrl,
    // Standard post-payment redirect for rentals — the renter lands on
    // /payment/complete/rental which verifies and forwards to the rental receipt.
    buildRedirectUrl: consumerAppUrl
      ? (anonId) =>
          new URL(
            `/payment/complete/rental?rentalBookingId=${bookingIds[0]}&anonId=${anonId}`,
            consumerAppUrl,
          ).toString()
      : undefined,
    // Only Mollie takes a per-payment webhook URL; other rails ignore it.
    webhookUrl: consumerAppUrl ? new URL('/api/webhooks/mollie', consumerAppUrl).toString() : undefined,
  })

  if (result.status === 'error') {
    return {
      status: 'error',
      errors: [result.reason === 'in_progress' ? 'A payment is already in progress for this rental' : result.error],
    }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  const rentalFee =
    result.guestServiceFee > 0 ? { guestServiceFee: result.guestServiceFee, guestTotal: result.guestTotal } : {}
  if (result.demo) {
    return { status: 'ok', amount: result.amount, ...rentalFee, demo: true, bookingId: result.bookingId }
  }
  return { status: 'ok', amount: result.amount, ...rentalFee, checkoutUrl: result.checkoutUrl, bookingId: result.bookingId }
}

/**
 * Poll the live payment status of a rental collection (the manage screen calls
 * this on an interval while the QR is shown). Reads the webhook-updated status
 * and, as a fallback, re-verifies with the provider: a confirmed payment is
 * finalised (idempotent invoices, status → complete for all bookings sharing the
 * ref); a failed/expired one reverts the whole group to `paid-in-cash` so the
 * rented items survive (`reverifyCollectingRentalGroup`).
 */
export async function getRentalCollectStatus(
  siteId: string,
  bookingId: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true, status: true, paymentRef: true },
  })
  if (!booking || booking.siteId !== siteId) {
    return { status: 'error', errors: ['Rental booking not found'] }
  }

  if (booking.status === RENTAL_COMPLETE) {
    return { status: 'ok', paymentStatus: 'complete' as const }
  }

  if (booking.status === RENTAL_PROCESSING && booking.paymentRef) {
    const outcome = await reverifyCollectingRentalGroup(bookingId, booking.paymentRef)
    if (outcome === 'complete') {
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', paymentStatus: 'complete' as const }
    }
    if (outcome === 'reverted') {
      revalidatePath(`/sites/${siteId}/manage`)
      return { status: 'ok', paymentStatus: 'failed' as const }
    }
    if (outcome === 'changed') {
      // A webhook / another poll moved the group first: report what it is now.
      const now = await prisma.rentalBooking.findUnique({ where: { id: bookingId }, select: { status: true, paymentRef: true } })
      revalidatePath(`/sites/${siteId}/manage`)
      if (now?.status === RENTAL_COMPLETE) return { status: 'ok', paymentStatus: 'complete' as const }
      if (now?.status === RENTAL_PROCESSING && now.paymentRef) return { status: 'ok', paymentStatus: 'processing' as const }
      return { status: 'ok', paymentStatus: 'cash' as const }
    }
    return { status: 'ok', paymentStatus: 'processing' as const }
  }

  return { status: 'ok', paymentStatus: 'cash' as const }
}

/**
 * Abandon an in-flight rental collection (operator closed the QR before the
 * renter paid). `abandonRentalCollect` re-verifies once (a payment that went
 * through is finalised → `complete`), closes the provider checkout and reverts
 * the whole group to `paid-in-cash`, keeping the rented items in a safe state
 * that can be re-collected or settled in cash. Idempotent / no-op for a booking
 * that isn't mid-collection.
 */
export async function cancelRentalCollection(
  siteId: string,
  bookingId: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true },
  })
  if (!booking || booking.siteId !== siteId) {
    return { status: 'error', errors: ['Rental booking not found'] }
  }

  const result = await abandonRentalCollect(bookingId)
  if (result.status === 'error') return { status: 'error', errors: [result.error] }
  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', paymentStatus: result.paymentStatus }
}

// ─── Refund a paid rental (staff, full, any online provider) ────────────────

/**
 * What a staff refund of a paid rental returns to the guest, from STORED values: the venue amount
 * (sum of the group's `paymentAmount`), the snapshotted guest fee (on the group's anchor booking)
 * and their total — the exact amount `refundRentalBooking` gives back (refunds are always full).
 * `itemCount` is the number of bookings under the one payment (they are all cancelled together).
 */
export async function getRentalRefundQuote(siteId: string, bookingId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true, status: true, paymentRef: true },
  })
  if (!booking || booking.siteId !== siteId) return { status: 'error', errors: ['Rental booking not found'] }
  if (booking.status !== RENTAL_COMPLETE || !booking.paymentRef) {
    return { status: 'error', errors: ['Only a paid rental can be refunded'] }
  }

  const group = await prisma.rentalBooking.findMany({
    where: { siteId, paymentRef: booking.paymentRef },
    select: { paymentAmount: true, guestServiceFee: true },
  })
  const amount = round(group.reduce((sum, b) => sum + (b.paymentAmount ?? 0), 0))
  const fee = round(group.reduce((sum, b) => sum + (b.guestServiceFee ?? 0), 0))
  return {
    status: 'ok',
    amount,
    guestServiceFee: fee,
    guestTotal: guestTotal(amount, fee),
    itemCount: group.length,
  }
}

/**
 * Staff refund of a paid rental, in FULL, on the provider that took the money (Mollie `tr_`,
 * Stripe `stripe_cs_`, demo `pi_demo_` = no provider call). One payment covers a GROUP (every
 * booking sharing the `paymentRef`): one refund, then the WHOLE group moves to `RENTAL_REFUNDED`
 * (stock freed). Staff may refund regardless of pickup / return state.
 *
 * Order: provider refund first, then the status write. `refundPaymentFull` treats "already
 * refunded at the provider" as success and runs the guest-fee settlement + commission-cap
 * reversal, so a status write that failed after a successful refund is recovered by pressing the
 * button again. Cash walk-ins (no provider money) and processing collections are refused;
 * already refunded / cancelled is an idempotent ok. Sends no guest email (like `refundReservation`).
 *
 * `needsReconnect` only for Mollie refs (the Mollie re-consent can't fix a Stripe permission error).
 */
export async function refundRentalBooking(siteId: string, bookingId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true, status: true, paymentRef: true },
  })
  if (!booking || booking.siteId !== siteId) return { status: 'error', errors: ['Rental booking not found'] }

  if (booking.status === RENTAL_REFUNDED || booking.status === RENTAL_CANCELED) return { status: 'ok' }
  if (booking.status === RENTAL_PROCESSING) {
    return { status: 'error', errors: ['A payment is still being collected - cancel the collection first'] }
  }
  if (booking.status !== RENTAL_COMPLETE || !booking.paymentRef) {
    return { status: 'error', errors: ['Only a paid rental can be refunded'] }
  }

  const partnerAccountId = await resolvePartnerAccountId(siteId)
  const result = await refundPaymentFull(booking.paymentRef, partnerAccountId)
  if (result.status === 'error') {
    return {
      status: 'error',
      errors: [result.error],
      needsReconnect: !!result.needsReconnect && providerFromRef(booking.paymentRef) === 'mollie',
    }
  }

  // The whole payment group, scoped to this site. Idempotent: only still-complete rows move.
  const moved = await prisma.rentalBooking.updateMany({
    where: { siteId, paymentRef: booking.paymentRef, status: RENTAL_COMPLETE },
    data: { status: RENTAL_REFUNDED },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', refundedBookings: moved.count }
}

// ═══════════════════════════════════════════════════════════════════════════
// TILL ACTIONS (per-worker cash reconciliation)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Read the current worker's OPEN till at this site — cash they've taken since
 * their last `TillClose` (today-scoped). The current worker is client state
 * (the toolbar chip's localStorage), so this is a thin token-gated read of the
 * shared `getOpenTill` aggregation. Validates the worker belongs to the account
 * before reading so a stale/foreign id can't probe another account's till.
 *
 * Day-anchored (track 016): `total`/`count` remain the sweepable balance
 * (today + carryOver — unchanged close semantics); `today`/`carryOver` split
 * it out so the caller can surface "today's cash" vs. uncounted prior-day cash.
 */
export async function getTillStatus(
  siteId: string,
  employeeId: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const valid = await resolveEmployeeId(employeeId, ownership.userId)
  if (!valid) return { status: 'error', errors: ['Unknown worker'] }

  const { start: dayStart } = await siteTodayBounds(siteId)
  const { total, count, today, carryOver } = await getOpenTill(siteId, valid, dayStart)
  return { status: 'ok', total, count, today, carryOver }
}

/**
 * Close the current worker's till — the cash-handoff ritual at shift end.
 *
 * Day-anchored (track 016): routes through the shared `closeEmployeeTill`
 * snapshot writer (sweeps today + carryOver together, records the carryOver
 * portion on the TillClose row for audit). Closing an already-empty till is a
 * no-op (no snapshot written) so the history isn't littered with empty rows.
 * Idempotent in effect: a second close right after the first sees count 0 →
 * no-op.
 */
export async function closeTill(
  siteId: string,
  employeeId: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const valid = await resolveEmployeeId(employeeId, ownership.userId)
  if (!valid) return { status: 'error', errors: ['Unknown worker'] }

  const { start: dayStart } = await siteTodayBounds(siteId)
  const result = await closeEmployeeTill(siteId, valid, dayStart)

  if (!result.closed) {
    return {
      status: 'ok',
      total: result.till.total,
      count: result.till.count,
      today: result.till.today,
      carryOver: result.till.carryOver,
      closed: false,
    }
  }

  revalidatePath(`/sites/${siteId}/manage`)
  return {
    status: 'ok',
    total: result.totalAmount,
    count: result.txnCount,
    today: result.till.today,
    carryOver: result.till.carryOver,
    closed: true,
    carryOverAmount: result.carryOverAmount,
    carryOverCount: result.carryOverCount,
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// GUEST LOOKUP / ARRIVALS (track 010 — the "Guests" host stand)
// ═══════════════════════════════════════════════════════════════════════════

/** How far ahead a name/phone search reaches (the grid only shows today). */
const RESERVATION_SEARCH_WINDOW_DAYS = 90
/** Cap on rows returned so a broad query can't pull the whole reservation book. */
const RESERVATION_SEARCH_CAP = 50

/** A reservation summary row for the Guests sheet (arrivals list + search). */
export type ReservationMatch = {
  id: string
  status: string
  operationalStatus: string
  from: Date
  to: Date
  guestName: string | null
  guestContact: string | null
  internalNotes: string | null
  paymentRef: string | null
  /** Number of seats on the booking (party size). */
  partySize: number
  items: { id: string; number: number; seatLabel: string | null }[]
  /** Email of the linked account (online bookings); null for staff-created. */
  userEmail: string | null
}

/**
 * Floor reservation lookup + today's arrivals for the manage page (track 010).
 *
 * **No `query` → today's ARRIVALS:** bookings overlapping today that are still
 * `expected` (not yet checked in) — online paid (`complete`) + staff holds
 * (`held`). The bed grid only shows today as colour; this is the scannable
 * "who's coming" list staff can prep against.
 *
 * **With `query` → name / phone / email SEARCH** across `[today, +90d]`, so the
 * floor can find a booking that ISN'T on today's grid (future-dated, early
 * arrival) — the gap the token-gated page can't otherwise reach (the only other
 * search, frontdesk `searchAllReservations`, is owner-session-only). Matches
 * `guestName` / `guestContact` and the linked account's email/name,
 * case-insensitively; canceled/refunded excluded; capped + date-sorted.
 *
 * Read-only — no mutation, so no new access-key blast radius. token-or-session.
 */
export async function findReservations(
  siteId: string,
  query?: string,
  accessKey?: string,
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)
  const q = query?.trim()

  const where: Prisma.ReservationWhereInput = q
    ? {
        siteId,
        status: { notIn: [RESERVATION_CANCELED, RESERVATION_REFUNDED] },
        // Blocks are out-of-service markers, not guests — managed on the grid, not
        // found here. (Operational floor search; investigation/history is owner-side.)
        operationalStatus: { not: 'blocked' },
        from: { lte: dayjs().add(RESERVATION_SEARCH_WINDOW_DAYS, 'day').endOf('day').toDate() },
        to: { gte: todayStart },
        OR: [
          { guestName: { contains: q, mode: 'insensitive' } },
          { guestContact: { contains: q, mode: 'insensitive' } },
          // Seat / bed number — "who's on 101?". seatLabel is the on-grid label.
          { items: { some: { seatLabel: { contains: q, mode: 'insensitive' } } } },
          // The consumer's own email/name — ONLY on consumer bookings. Staff-created
          // bookings (walk-in/hold/block) have user = the site owner, so matching
          // user.* there would surface every staff booking by the owner's name.
          { AND: [{ userId: { not: ownership.userId } }, { user: { email: { contains: q, mode: 'insensitive' } } }] },
          { AND: [{ userId: { not: ownership.userId } }, { user: { name: { contains: q, mode: 'insensitive' } } }] },
        ],
      }
    : {
        siteId,
        operationalStatus: OP_EXPECTED,
        status: { in: [RESERVATION_COMPLETE, RESERVATION_HELD] },
        from: { lte: todayEnd },
        to: { gte: todayStart },
      }

  const rows = (await prisma.reservation.findMany({
    where,
    select: {
      id: true,
      status: true,
      operationalStatus: true,
      from: true,
      to: true,
      guestName: true,
      guestContact: true,
      internalNotes: true,
      paymentRef: true,
      items: { select: { id: true, number: true, seatLabel: true }, orderBy: { number: 'asc' } },
      user: { select: { email: true } },
    },
    orderBy: { from: 'asc' },
    take: RESERVATION_SEARCH_CAP,
  })) ?? []

  const reservations: ReservationMatch[] = rows.map((r) => ({
    id: r.id,
    status: r.status,
    operationalStatus: r.operationalStatus,
    from: r.from,
    to: r.to,
    guestName: r.guestName,
    guestContact: r.guestContact,
    internalNotes: r.internalNotes,
    paymentRef: r.paymentRef,
    partySize: r.items.length,
    items: r.items,
    userEmail: r.user?.email ?? null,
  }))

  return { status: 'ok' as const, reservations }
}

// ═══════════════════════════════════════════════════════════════════════════
// RENTAL BOOKING ACTIONS
// ═══════════════════════════════════════════════════════════════════════════

// ─── Mark rental picked up ──────────────────────────────────────────────────

export async function markRentalPickedUp(siteId: string, bookingId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true, operationalStatus: true },
  })
  if (!booking || booking.siteId !== siteId) {
    return { status: 'error', errors: ['Booking not found'] }
  }
  if (booking.operationalStatus !== OP_RESERVED) {
    return { status: 'error', errors: [`Cannot pick up from status: ${booking.operationalStatus}`] }
  }

  await prisma.rentalBooking.update({
    where: { id: bookingId },
    data: {
      operationalStatus: OP_PICKED_UP,
      pickedUpAt: new Date(),
    },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Mark rental returned ───────────────────────────────────────────────────

export async function markRentalReturned(siteId: string, bookingId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { siteId: true, operationalStatus: true },
  })
  if (!booking || booking.siteId !== siteId) {
    return { status: 'error', errors: ['Booking not found'] }
  }
  if (booking.operationalStatus !== OP_PICKED_UP) {
    return { status: 'error', errors: [`Cannot return from status: ${booking.operationalStatus}`] }
  }

  await prisma.rentalBooking.update({
    where: { id: bookingId },
    data: {
      operationalStatus: OP_RETURNED,
      returnedAt: new Date(),
    },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Create walk-in rental ──────────────────────────────────────────────────

export async function createWalkInRental(input: {
  siteId: string
  items: { rentalItemId: string; quantity: number }[]
  durationType: 'hours' | 'days'
  hours?: number
  guestName?: string
  paymentType: 'cash' | 'free'
  /**
   * When true (genuine cash only), record a TillEntry for each created booking
   * so the ledger-sourced till reflects the cash taken. The Card(QR) path MUST
   * pass false here — the online QR collect is the payment; a cash entry
   * would double-count the same transaction. Defaults to false (no settlement).
   */
  recordCashSettlement?: boolean
  accessKey?: string
  employeeId?: string
}) {
  // Input validation
  if (!input.items.length) {
    return { status: 'error', errors: ['Select at least one item'] }
  }
  if (input.items.length > 20) {
    return { status: 'error', errors: ['Too many items (max 20)'] }
  }
  if (!['hours', 'days'].includes(input.durationType)) {
    return { status: 'error', errors: ['Invalid duration type'] }
  }
  if (!['cash', 'free'].includes(input.paymentType)) {
    return { status: 'error', errors: ['Invalid payment type'] }
  }
  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100) {
      return { status: 'error', errors: ['Quantity must be 1–100'] }
    }
  }
  if (input.hours !== undefined && (isNaN(Number(input.hours)) || Number(input.hours) < 1 || Number(input.hours) > 24)) {
    return { status: 'error', errors: ['Hours must be 1–24'] }
  }

  const ownership = await verifySiteOwnership(input.siteId, input.accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }
  if (input.paymentType === 'cash') {
    const gated = await paymentsGateError('cash', { siteId: input.siteId })
    if (gated) return { status: 'error', errors: [gated] }
  }

  const stampedEmployeeId = await resolveEmployeeId(input.employeeId, ownership.userId)

  const now = new Date()
  const from = now

  // For the all-day branch, anchor `to` to the venue-local end-of-day (not the
  // server TZ). Hourly bookings use a simple duration offset from `now` — the
  // venue TZ is irrelevant for hour arithmetic, only for civil-day boundaries.
  let to: Date
  if (input.durationType === 'days') {
    const rentalSite = await prisma.site.findUnique({
      where: { id: input.siteId },
      select: { timeZone: true, locationLat: true, locationLng: true },
    })
    to = siteDayBounds(buildSiteTimezone(rentalSite ?? {})).end
  } else {
    to = dayjs(now).add(input.hours || 1, 'hour').toDate()
  }

  // Load rental items to calculate pricing
  const rentalItemIds = input.items.map(i => i.rentalItemId)
  const rentalItems = await prisma.rentalItem.findMany({
    where: { id: { in: rentalItemIds }, siteId: input.siteId, active: true },
  })

  if (rentalItems.length !== rentalItemIds.length) {
    return { status: 'error', errors: ['Some items are not available'] }
  }

  // Build booking inputs with DB-fetched pricing.
  // createRentalBookingsWithGuard owns the availability check and all-or-nothing
  // creation inside a transaction — we must NOT recompute money here; just
  // translate the already-computed prices into the guard's input shape.
  const hours = (to.getTime() - from.getTime()) / (1000 * 60 * 60)
  const days = Math.max(1, Math.ceil(hours / 24))

  const bookingInputs = input.items.map(cartItem => {
    const rentalItem = rentalItems.find(ri => ri.id === cartItem.rentalItemId)!

    let totalPrice = 0
    if (input.paymentType === 'free') {
      totalPrice = 0
    } else if (input.durationType === 'hours' && rentalItem.pricePerHour) {
      totalPrice = rentalItem.pricePerHour * Math.ceil(hours) * cartItem.quantity
    } else if (rentalItem.pricePerDay) {
      totalPrice = rentalItem.pricePerDay * days * cartItem.quantity
    } else if (rentalItem.pricePerHour) {
      totalPrice = rentalItem.pricePerHour * Math.ceil(hours) * cartItem.quantity
    }

    return {
      rentalItemId: cartItem.rentalItemId,
      siteId: input.siteId,
      userId: ownership.userId,
      from,
      to,
      quantity: cartItem.quantity,
      durationType: input.durationType,
      totalPrice,
      paymentAmount: totalPrice,
      status: input.paymentType === 'cash' ? RESERVATION_PAID_IN_CASH : RENTAL_COMPLETE,
      operationalStatus: OP_PICKED_UP,
      pickedUpAt: new Date(),
      guestName: input.guestName?.slice(0, 200) || null,
      employeeId: stampedEmployeeId,
    }
  })

  // createRentalBookingsWithGuard collapses availability-check + create into one
  // $transaction with SELECT … FOR UPDATE on the RentalItem rows. The second
  // concurrent request blocks until the first commits, then re-aggregates and
  // sees the already-created bookings — eliminating the race that previously
  // allowed total bookings to exceed totalQuantity.
  const guardResult = await createRentalBookingsWithGuard(bookingInputs)

  if (guardResult.outcome === 'unavailable') {
    const unavailableItem = rentalItems.find(ri => ri.id === guardResult.rentalItemId)
    const name = unavailableItem?.name ?? 'Requested item'
    return { status: 'error', errors: [`Not enough "${name}" available`] }
  }

  // Record a cash TillEntry for each created booking — ONLY for genuine cash.
  // The Card(QR) path MUST NOT record a settlement here; that path creates
  // bookings as paid-in-cash so paymentAmount is persisted, then routes to
  // collectRentalPayment (QR). Recording a TillEntry here for the card
  // path would double-count: once as cash below, once when the provider settles.
  // Free bookings have paymentAmount 0 — skip them even if flag is somehow set.
  if (input.recordCashSettlement && input.paymentType === 'cash') {
    const bookingIdToAmount = new Map<string, number>()
    for (let i = 0; i < guardResult.bookingIds.length; i++) {
      const bi = bookingInputs[i]
      if (bi && bi.paymentAmount > 0) {
        bookingIdToAmount.set(guardResult.bookingIds[i]!, bi.paymentAmount)
      }
    }
    await Promise.all(
      Array.from(bookingIdToAmount.entries()).map(([rentalBookingId, amount]) =>
        recordSettlement({
          siteId: input.siteId,
          rentalBookingId,
          employeeId: stampedEmployeeId,
          amount,
        }),
      ),
    )
    // Issue a PARTNER-only cash receipt for each genuine cash rental booking.
    // Non-blocking — receipt failure must not roll back the sale.
    // Only for genuine cash (recordCashSettlement=true); Card/QR path gets its
    // invoice via processConfirmedRentalBooking after the provider settles.
    await Promise.all(
      guardResult.bookingIds.map(async (bookingId) => {
        try {
          await processCashRentalBooking(bookingId)
        } catch (e) {
          console.error('[cash-receipt] rental booking', bookingId, e)
        }
      }),
    )
  }

  revalidatePath(`/sites/${input.siteId}/manage`)
  return { status: 'ok', bookingIds: guardResult.bookingIds }
}

// ═══════════════════════════════════════════════════════════════════════════
// POOL SEAT ACTIONS
// ═══════════════════════════════════════════════════════════════════════════

// Pool seats are ad-hoc overflow loungers: status='pool', sentinel coords (0,0),
// number = parcel*10000 + 9900 + seq (e.g. parcel 1 → 19901, 19902…).
// They are invisible to consumers (consumer side filters status:'active') and
// excluded from the headline occupancy summary — tracked only in their own section.

const POOL_BAND_BASE = 9900 // seq starts after this within each parcel's 10k block

/**
 * Computes the next available number in a parcel's pool band.
 * Pool band: parcel*10000 + 9901 to parcel*10000 + 9999 (max 99 seats).
 * Returns { number } on success or { error } when the band is exhausted.
 */
async function nextPoolNumber(
  siteId: string,
  parcel: number
): Promise<{ number: number } | { error: string }> {
  const bandMin = parcel * 10000 + POOL_BAND_BASE + 1
  const bandMax = parcel * 10000 + 9999

  const existing = await prisma.inventoryItem.findMany({
    where: {
      siteId,
      status: 'pool',
      group: parcel,
      number: { gte: bandMin, lte: bandMax },
    },
    select: { number: true },
    orderBy: { number: 'desc' },
  })

  const maxSeq = existing.length > 0 ? existing[0]!.number - (parcel * 10000 + POOL_BAND_BASE) : 0
  const nextSeq = maxSeq + 1

  if (nextSeq > 99) {
    return { error: 'Maximum pool seats per parcel reached (99)' }
  }

  return { number: parcel * 10000 + POOL_BAND_BASE + nextSeq }
}

// ─── Create pool seat ────────────────────────────────────────────────────────

export async function createPoolSeat(siteId: string, parcel: number, accessKey?: string) {
  if (!Number.isInteger(parcel) || parcel < 1 || parcel > 9) {
    return { status: 'error', errors: ['Invalid parcel number'] }
  }

  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // CR-002: plan hamaca limit (a pool seat is one InventoryItem row = one hamaca).
  const hamacaLimit = await checkHamacaLimit(siteId, 1)
  if (!hamacaLimit.allowed) return { status: 'error', errors: [hamacaLimitMessage(hamacaLimit)] }

  // Find the highest existing pool number in this parcel's pool band
  const poolNum = await nextPoolNumber(siteId, parcel)
  if ('error' in poolNum) {
    return { status: 'error', errors: [poolNum.error] }
  }

  await prisma.inventoryItem.create({
    data: {
      siteId,
      userId: ownership.userId,
      number: poolNum.number,
      status: 'pool',
      group: parcel,
      locationLat: '0',
      locationLng: '0',
      schematicX: null,
      schematicY: null,
      itemGroupId: null,
      pairId: null,
    },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Add extra seat to a sunbed group ────────────────────────────────────────
//
// Creates a status='pool' InventoryItem linked to the anchor item's SunbedGroup.
// If the anchor doesn't have a SunbedGroup yet (legacy paired beds), one is
// created and both the anchor and its pair partner are updated to reference it.

export async function addSeatToGroup(siteId: string, itemId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Load anchor item with all fields needed for group resolution and pool numbering
  const anchor = await prisma.inventoryItem.findUnique({
    where: { id: itemId },
    select: {
      siteId: true,
      group: true,
      number: true,
      status: true,
      sunbedGroupId: true,
    },
  })

  if (!anchor || anchor.siteId !== siteId) {
    return { status: 'error', errors: ['Item not found'] }
  }
  // A FREE pool seat (no group) can't seed a group. A GROUP-EXTRA pool seat
  // (already linked to a SunbedGroup) CAN — clicking it adds another extra to the
  // same group, reusing its sunbedGroupId below.
  if (anchor.status === 'pool' && !anchor.sunbedGroupId) {
    return { status: 'error', errors: ['Cannot add a group seat to a free pool seat'] }
  }

  // CR-002: plan hamaca limit (a pool seat is one InventoryItem row = one hamaca).
  const hamacaLimit = await checkHamacaLimit(siteId, 1)
  if (!hamacaLimit.allowed) return { status: 'error', errors: [hamacaLimitMessage(hamacaLimit)] }

  // Compute next pool number before entering the transaction (avoids holding the
  // transaction open while doing a findMany that isn't write-conflicting anyway).
  const poolNum = await nextPoolNumber(siteId, anchor.group)
  if ('error' in poolNum) {
    return { status: 'error', errors: [poolNum.error] }
  }

  const newItem = await prisma.$transaction(async (tx) => {
    let groupId: string

    if (anchor.sunbedGroupId) {
      // Group already exists — use it directly
      groupId = anchor.sunbedGroupId
    } else {
      // Self-heal: an ungrouped anchor gets its own SunbedGroup. (Track 021 P1
      // removed the legacy pair-partner pull — no row anywhere carries a pairId
      // without a group, and grouping is the only pairing representation.)
      const newGroup = await tx.sunbedGroup.create({ data: { siteId } })
      groupId = newGroup.id

      const pairPartnerId: string | null = null

      // Update the anchor
      await tx.inventoryItem.update({
        where: { id: itemId },
        data: { sunbedGroupId: groupId },
      })

      // Update the pair partner (if any)
      if (pairPartnerId) {
        await tx.inventoryItem.update({
          where: { id: pairPartnerId },
          data: { sunbedGroupId: groupId },
        })
      }
    }

    return tx.inventoryItem.create({
      data: {
        siteId,
        userId: ownership.userId,
        number: poolNum.number,
        status: 'pool',
        group: anchor.group,
        locationLat: '0',
        locationLng: '0',
        schematicX: null,
        schematicY: null,
        itemGroupId: null,
        pairId: null,
        sunbedGroupId: groupId,
      },
    })
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok', itemId: newItem.id }
}

// ─── Remove a group extra seat ────────────────────────────────────────────────
//
// Deletes a status='pool' item that belongs to a SunbedGroup (a group extra).
// Plain pool seats (no sunbedGroupId) must be removed via deletePoolSeat.

export async function removeGroupSeat(siteId: string, itemId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const item = await prisma.inventoryItem.findUnique({
    where: { id: itemId },
    select: { siteId: true, status: true, sunbedGroupId: true },
  })

  if (!item || item.siteId !== siteId) {
    return { status: 'error', errors: ['Item not found'] }
  }
  if (item.status !== 'pool' || item.sunbedGroupId == null) {
    return { status: 'error', errors: ['Item is not a group extra seat'] }
  }

  // Reject if the seat has an active reservation today
  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)
  const activeReservation = await prisma.reservation.findFirst({
    where: {
      siteId,
      from: { lte: todayEnd },
      to: { gte: todayStart },
      operationalStatus: { notIn: ['departed', 'no-show'] },
      items: { some: { id: itemId } },
    },
  })
  if (activeReservation) {
    return { status: 'error', errors: ['Release the seat before removing it'] }
  }

  await prisma.inventoryItem.delete({ where: { id: itemId } })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Delete pool seat ────────────────────────────────────────────────────────

export async function deletePoolSeat(siteId: string, itemId: string, accessKey?: string) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  // Load item and verify it belongs to this site and is a pool seat
  const item = await prisma.inventoryItem.findUnique({
    where: { id: itemId },
    select: { siteId: true, status: true, number: true },
  })
  if (!item || item.siteId !== siteId) {
    return { status: 'error', errors: ['Item not found'] }
  }
  if (item.status !== 'pool') {
    return { status: 'error', errors: ['Item is not a pool seat'] }
  }

  // Reject if the seat has an active reservation (not departed/no-show)
  const { start: todayStart, end: todayEnd } = await siteTodayBounds(siteId)
  const activeReservation = await prisma.reservation.findFirst({
    where: {
      siteId,
      from: { lte: todayEnd },
      to: { gte: todayStart },
      operationalStatus: { notIn: ['departed', 'no-show'] },
      items: { some: { id: itemId } },
    },
  })
  if (activeReservation) {
    return { status: 'error', errors: ['Release the seat before removing it'] }
  }

  await prisma.inventoryItem.delete({ where: { id: itemId } })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ─── Remove failed reservation (payment never completed) ─────────────────────

/**
 * Permanently deletes a failed-payment reservation and frees the seat.
 *
 * Only targets reservations whose status is RESERVATION_PAYMENT_FAILED
 * ('payment_failed') or the legacy literal 'error'. No refund is issued —
 * these reservations never collected money.
 *
 * The guard (`status === RESERVATION_PAYMENT_FAILED || status === 'error'`)
 * ensures this action can NEVER delete a paid, held, or active reservation.
 *
 * After deletion, `revalidatePath` refreshes the manage page so the seat
 * appears free immediately.
 */
export async function removeFailedReservation(
  siteId: string,
  reservationId: string,
  accessKey?: string
) {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { siteId: true, status: true },
  })

  if (!reservation || reservation.siteId !== siteId) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  // Guard: only delete genuinely failed reservations — never paid/held/active ones.
  const isFailed = reservation.status === RESERVATION_PAYMENT_FAILED || reservation.status === 'error'
  if (!isFailed) {
    return { status: 'error', errors: ['Reservation is not in a failed-payment state'] }
  }

  await prisma.reservation.deleteMany({
    where: { id: reservationId, siteId },
  })

  revalidatePath(`/sites/${siteId}/manage`)
  return { status: 'ok' }
}

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN-GATED TILL SUMMARY ACTIONS
// Gate: verifySiteAdmin — requires 'admin' in token resources (stricter than
// the regular manage gate). Owner/sudo sessions pass via the session path.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Live (unclosed) till totals for every roster employee at this site.
 *
 * Each employee's balance is cash since their own last TillClose, so a worker
 * who forgot to close on a prior day surfaces their full uncounted balance
 * here. Designed for the admin till-summary panel on the manage page.
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getOpenTills(
  siteId: string,
  accessKey?: string,
): Promise<{ status: string; tills?: EmployeeTill[]; errors?: string[] }> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  const { start: dayStart } = await siteTodayBounds(siteId)
  const tills = await getOpenTillsByEmployee(siteId, dayStart)
  return { status: 'ok', tills }
}

/** ISO 8601 date format YYYY-MM-DD */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Per-employee cash totals for a single civil day at this site.
 *
 * `dateIso` must be `'YYYY-MM-DD'`. Day bounds are computed in venue-local
 * time using the same `siteDayBounds` approach the manage page uses, so the
 * result is aligned with whatever shift day the operator sees on screen.
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getTillDayReport(
  siteId: string,
  dateIso: string,
  accessKey?: string,
): Promise<{ status: string; tills?: EmployeeCashTotal[]; errors?: string[] }> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  if (!ISO_DATE_RE.test(dateIso)) {
    return { status: 'error', errors: ['Invalid date format — expected YYYY-MM-DD'] }
  }

  // Fetch the site timezone to compute venue-local day bounds (the same
  // approach manage/page.tsx uses via siteDayBounds).
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  if (!site) return { status: 'error', errors: ['Site not found'] }

  // siteDayBounds accepts an optional `now` Date: pass noon UTC on the
  // requested date so DST-edge days resolve unambiguously to the civil day
  // the operator chose (same technique used by holdBed/compBed actions).
  const nominalNoon = new Date(`${dateIso}T12:00:00.000Z`)
  const { start: from, end: to } = siteDayBounds(buildSiteTimezone(site), nominalNoon)

  const tills = await getTillByEmployee(siteId, from, to)
  return { status: 'ok', tills }
}

/**
 * End-of-day cash-up ("cierre de caja") — admin-gated.
 *
 * **Cash-up only** — does NOT touch the floor or any reservation status.
 * A real calendar-day change mutates no reservations automatically (occupants
 * age out of the date window, stayovers carry over, blocks persist), so
 * closeDay matching "same effect as a day change" means leaving the floor
 * completely untouched.
 *
 * Calls `closeAllOpenTills(siteId, dayStart)` from `@repo/data/till`, which
 * snapshots a TillClose row for every roster employee with a non-zero open
 * balance (today + carryOver swept together). Idempotent: if all tills are
 * already at zero the call is a no-op. `carryOverClosed` surfaces how much of
 * the swept total came from before today (the "€Y from previous days" line).
 *
 * Gate: verifySiteAdmin — requires 'admin' in token resources, or owner/sudo
 * session. A plain manage_site token is deliberately rejected.
 */
export async function closeDay(
  siteId: string,
  accessKey?: string,
): Promise<{
  status: string
  closedCount?: number
  totalClosed?: number
  carryOverClosed?: number
  errors?: string[]
}> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  // Close all open tills (idempotent; no-op when all zero).
  const { start: dayStart } = await siteTodayBounds(siteId)
  const { closedCount, totalClosed, carryOverClosed } = await closeAllOpenTills(siteId, dayStart)

  revalidatePath(`/sites/${siteId}/manage`)
  revalidatePath(`/sites/${siteId}/manage/sunbeds`)
  revalidatePath(`/sites/${siteId}/manage/summary`)

  return { status: 'ok', closedCount, totalClosed, carryOverClosed }
}

/**
 * Itemised open-till breakdown per roster employee — same cash since last
 * close, but with the individual TillEntry rows included so the UI can list
 * each transaction (sunbed label, rental name, time, amount).
 *
 * Superset of getOpenTills: the `items` array sums to `total` and carries
 * the same `kind`/`label`/`at`/`amount` shape as OpenTillItem in @repo/data/till.
 * Used by the Open-tills tab in DailySummaryView to render per-bed inline rows.
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getOpenTillItems(
  siteId: string,
  accessKey?: string,
): Promise<{ status: string; tills?: EmployeeOpenTill[]; errors?: string[] }> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  const { start: dayStart } = await siteTodayBounds(siteId)
  const tills = await getOpenTillItemsByEmployee(siteId, dayStart)
  return { status: 'ok', tills }
}

/**
 * Per-employee itemised earnings breakup (cash + card) for a single civil day.
 *
 * Mirrors getTillDayReport's date validation and venue-local day-bounds approach
 * but calls getEmployeeShiftItems (both channels, by-sunbed) instead of
 * getTillByEmployee (cash-ledger only). Used by the Day report tab in
 * DailySummaryView to render per-employee/per-sunbed earnings rows.
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getDayShiftItems(
  siteId: string,
  dateIso: string,
  accessKey?: string,
): Promise<{ status: string; shifts?: EmployeeShift[]; errors?: string[] }> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  if (!ISO_DATE_RE.test(dateIso)) {
    return { status: 'error', errors: ['Invalid date format — expected YYYY-MM-DD'] }
  }

  const site = await prisma.site.findUnique({
    where: { id: siteId },
    select: { timeZone: true, locationLat: true, locationLng: true },
  })
  if (!site) return { status: 'error', errors: ['Site not found'] }

  // Use noon-UTC anchor to resolve DST-edge days unambiguously — same technique
  // as getTillDayReport.
  const nominalNoon = new Date(`${dateIso}T12:00:00.000Z`)
  const { start: from, end: to } = siteDayBounds(buildSiteTimezone(site), nominalNoon)

  const shifts = await getEmployeeShiftItems(siteId, from, to)
  return { status: 'ok', shifts }
}

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN-GATED TREND ANALYTICS ACTIONS
// Gate: verifySiteAdmin — requires 'admin' in token resources (stricter than
// the regular manage gate). Owner/sudo sessions pass via the session path.
//
// These expose the same data the accounting "Recent trend" card shows so
// the on-site admin can read trends from the manage surface without a
// separate session. Window math is identical to the accounting trend actions
// (same TREND_WINDOWS constant, same last-N-days rolling formula) so the
// numbers always agree for the same window.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Rolling-window days the manage trend lens accepts.
 * Mirrors TREND_WINDOWS in accounting/actions.ts (1, 7, 30, 365) so the
 * manage and accounting views always agree on what "30 days" means.
 */
const MANAGE_TREND_WINDOWS = [1, 7, 30, 365] as const
const MANAGE_TREND_DAY_MS = 24 * 60 * 60 * 1000

/**
 * All-channel revenue, occupancy, and operations trends for a rolling window
 * ending today — the manage-surface counterpart to the accounting trend cards.
 *
 * Returns THREE metrics in one round-trip so the client can switch between
 * them without extra fetches:
 *   - `revenue`    — by-channel (cash/qr/online) + summary
 *   - `occupancy`  — daily %, comps, + summary
 *   - `operations` — seat count + takings + summary
 *
 * Window math is IDENTICAL to getRevenueChannelTrend / getOccupancyTrend /
 * getOperationsTrend in accounting/actions.ts: `to = now`, `from = to -
 * (window-1)*DAY_MS`. Unknown `days` values clamp to 30 (same as accounting).
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getManageTrends(
  siteId: string,
  days: number,
  accessKey?: string,
): Promise<{
  status: string
  days?: number
  revenue?: { rows: DailyRevenueByChannel[]; summary: ChannelRevenueSummary }
  occupancy?: { rows: DailyOccupancy[]; summary: OccupancySummary }
  operations?: { rows: DailyReservationStats[]; summary: ReservationStatsSummary }
  errors?: string[]
}> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  // Clamp to the same window set accounting uses — unknown values → 30.
  const window = (MANAGE_TREND_WINDOWS as readonly number[]).includes(days) ? days : 30
  const to = new Date()
  const from = new Date(to.getTime() - (window - 1) * MANAGE_TREND_DAY_MS)

  // Fire all three queries in parallel — same functions accounting calls, same
  // window bounds, so numbers always agree for the same `days` value.
  const [revenueRows, occupancyRows, operationsRows] = await Promise.all([
    getRevenueByChannelByDay(siteId, from, to),
    getOccupancyByDay(siteId, from, to),
    getReservationDayStats(siteId, from, to),
  ])

  return {
    status: 'ok',
    days: window,
    revenue: { rows: revenueRows, summary: summarizeRevenueByChannel(revenueRows) },
    occupancy: { rows: occupancyRows, summary: summarizeOccupancy(occupancyRows) },
    operations: { rows: operationsRows, summary: summarizeReservationStats(operationsRows) },
  }
}

/**
 * Plain CSV revenue dump for a rolling window — the manage-surface counterpart
 * to getRevenueCsv in accounting/actions.ts. Same window math, same
 * `getReservationDayStats + toFiguresCsv` call chain — the SAME source that
 * feeds the Daily breakdown's seat counts, so the file and the screen always
 * agree. Useful for quick data exports from the on-site admin panel without
 * navigating to the accounting page.
 *
 * Gate: verifySiteAdmin (requires 'admin' in token resources).
 */
export async function getManageTrendsCsv(
  siteId: string,
  days: number,
  accessKey?: string,
): Promise<{ status: string; csv?: string; errors?: string[] }> {
  const auth = await verifySiteAdmin(siteId, accessKey)
  if (auth.error) return { status: 'error', errors: [auth.error] }

  const window = (MANAGE_TREND_WINDOWS as readonly number[]).includes(days) ? days : 30
  const to = new Date()
  const from = new Date(to.getTime() - (window - 1) * MANAGE_TREND_DAY_MS)

  const csv = toFiguresCsv(await getReservationDayStats(siteId, from, to))
  return { status: 'ok', csv }
}
// ─── Viva terminal registry (track 024, W8, packet C1) ──────────────────────
//
// Binds physical Viva Cloud Terminal devices (`VivaTerminal.terminalId`) to a
// site so the collect flow (packet C2) can offer a terminal picker. Same
// token-or-session gate (`verifySiteOwnership`) as every other manage action —
// registered in the gated-action registry and the RPC allowlist so the auth
// matrix and the mobile app both cover it automatically.

export interface VivaTerminalRow {
  id: string
  terminalId: string
  label: string | null
  lastSeenAt: Date | null
}

/** Registered terminals for the site, oldest-first. */
export async function listVivaTerminals(
  siteId: string,
  accessKey?: string,
): Promise<{ status: string; terminals?: VivaTerminalRow[]; errors?: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const terminals = await prisma.vivaTerminal.findMany({
    where: { siteId },
    orderBy: { createdAt: 'asc' },
    select: { id: true, terminalId: true, label: true, lastSeenAt: true },
  })

  return { status: 'ok', terminals: terminals ?? [] }
}

export interface VivaDiscoveredDevice {
  terminalId: string
  statusId: number
  sourceCode?: string
  /** Already bound to THIS site's registry. */
  registered: boolean
  label: string | null
}

/**
 * Searches the venue's Viva merchant for devices (`ISVSearchDevicesResponse`)
 * and marks which ones are already registered to this site. Requires the
 * site's partner account to be Viva-connected (`PartnerAccount.vivaMerchantId`)
 * — packet A2's merchant-connect leg, done via `/account/viva`.
 */
export async function discoverVivaTerminals(
  siteId: string,
  accessKey?: string,
): Promise<{ status: string; devices?: VivaDiscoveredDevice[]; errors?: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const partnerAccount = await prisma.partnerAccount.findUnique({
    where: { userId: ownership.userId },
    select: { vivaMerchantId: true },
  })
  if (!partnerAccount?.vivaMerchantId) {
    return { status: 'error', errors: ['Viva not connected'] }
  }

  const [devices, registered] = await Promise.all([
    getVivaClient().searchDevices(partnerAccount.vivaMerchantId),
    prisma.vivaTerminal.findMany({
      where: { siteId },
      select: { terminalId: true, label: true },
    }),
  ])

  const registeredMap = new Map((registered ?? []).map((r) => [r.terminalId, r.label]))

  return {
    status: 'ok',
    devices: (devices ?? []).map((d) => ({
      terminalId: d.terminalId,
      statusId: d.statusId,
      sourceCode: d.sourceCode,
      registered: registeredMap.has(d.terminalId),
      label: registeredMap.get(d.terminalId) ?? null,
    })),
  }
}

/**
 * Registers (or relabels) a Viva terminal for this site. `terminalId` is
 * globally unique (`VivaTerminal.terminalId @unique` — a physical device
 * belongs to one site), so a terminal already bound to a DIFFERENT site is
 * rejected rather than silently re-parented by the upsert.
 * `cashRegisterId` defaults to the site id (see the model's doc comment in
 * schema.prisma — it must stay stable across the terminal's lifetime).
 */
export async function registerVivaTerminal(
  siteId: string,
  terminalId: string,
  label?: string,
  accessKey?: string,
): Promise<{ status: string; terminal?: VivaTerminalRow; errors?: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  if (!terminalId || !terminalId.trim()) {
    return { status: 'error', errors: ['Terminal id is required'] }
  }

  const existing = await prisma.vivaTerminal.findUnique({ where: { terminalId } })
  if (existing && existing.siteId !== siteId) {
    return { status: 'error', errors: ['This terminal is already registered to another site'] }
  }

  const terminal = await prisma.vivaTerminal.upsert({
    where: { terminalId },
    create: { siteId, terminalId, label: label ?? null, cashRegisterId: siteId },
    update: { label: label ?? null },
    select: { id: true, terminalId: true, label: true, lastSeenAt: true },
  })

  revalidatePath(`/sites/${siteId}/general`)
  return { status: 'ok', terminal }
}

/** Removes a terminal from this site's registry (does not touch Viva itself). */
export async function removeVivaTerminal(
  siteId: string,
  terminalId: string,
  accessKey?: string,
): Promise<{ status: string; errors?: string[] }> {
  const ownership = await verifySiteOwnership(siteId, accessKey)
  if ('error' in ownership) return { status: 'error', errors: [ownership.error] }

  const existing = await prisma.vivaTerminal.findUnique({ where: { terminalId } })
  if (!existing || existing.siteId !== siteId) {
    return { status: 'error', errors: ['Terminal not found for this site'] }
  }

  await prisma.vivaTerminal.delete({ where: { terminalId } })

  revalidatePath(`/sites/${siteId}/general`)
  return { status: 'ok' }
}
