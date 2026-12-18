/**
 * Reservation state machine — the DB interpreter (track 018, P2 slice 2).
 *
 * SERVER-ONLY — imports prisma. The pure model (deriveState, TRANSITIONS,
 * resolveTransition) lives in `./reservation-machine` (client-safe); this module
 * executes it against the database:
 *
 *   applyTransition(reservationId, event, opts)
 *     1. load the reservation + today-row + till evidence (venue-local day)
 *     2. deriveState → resolveTransition (null ⇒ typed rejection)
 *     3. execute the row's effect keys via named executors
 *     4. write the post state (status via storageForState; occupancy via a
 *        day-row transition — today's ReservationDay + parent mirror, atomic)
 *
 * Effect coverage is deliberately partial in this slice: transitions on EXISTING
 * reservations (settle / unreserve / occupancy / splits / GC). Rows whose effects
 * involve provider calls or row creation (mollie*, conflictGuardCreate, …) return
 * outcome 'unsupported' until their executors land with the action migration (P4)
 * — applyTransition never half-runs a row.
 *
 * Known duplication (unified in P4): the day-row write mirrors
 * apps/partner/.../reservation-day.ts `applyDayTransition` semantics. It lives
 * here because @repo/data cannot import from apps/*; the partner module will
 * delegate here when actions migrate.
 *
 * I4 defense-in-depth: `deleteRow` refuses — regardless of what the table says —
 * when the reservation has ANY TillEntry (voided included: refund history) or
 * invoice. The table already confines deletes to zero-money states; this guard
 * catches storage drift.
 */

import { Prisma } from '@prisma/client'
import prisma from '../index'
import { siteDayBounds, siteDayKey, type SiteTimezone } from './site-day'
import {
  deriveState,
  resolveTransition,
  storageForState,
  opForOcc,
  partitionAmount,
  type CompoundState,
  type Condition,
  type EventName,
  type EffectKey,
  type TransitionSpec,
} from './reservation-machine'
import { randomUUID } from 'node:crypto'
import { recordSettlement } from './till'
import { isDemoPayment, isStripeTerminalRef, stripeTerminalRef, stripeIdFromRef } from './payment-refs'
import {
  processConfirmedReservation, issueCashCreditNote,
  loadFeeContext, resolveServiceFee, chargeableServiceFee, serviceFeeForPayment, cappedCommission,
  type FeeContext,
} from './payment'
import { capSourceKey } from './commission-cap'
import { guestTotal } from './guest-fee'
import { guestChargeForReservation } from './guest-charge'
import { createCollectCheckout } from './collect'
import {
  reverifyAndFinalizeReservation,
  cancelReservationMolliePayment,
} from './reservation-payment'
import { abandonCheckout } from './payment-abandon'
import { parseCollectRollback, type CollectRollback, type RollbackKind } from './collect-rollback'
import {
  ATTEMPT_ABANDONED, ATTEMPT_FAILED,
  attachRef, claimAttempt, closeAttemptByRef, releaseAttempt,
} from './payment-attempt'
import {
  BLOCKING_STATUSES, OP_DEPARTED, OP_EXPECTED, OP_NO_SHOW,
  RESERVATION_COMPLETE, RESERVATION_HELD, RESERVATION_PAID_IN_CASH, RESERVATION_PAYMENT_FAILED, RESERVATION_PROCESSING,
} from './reservation-status'
import {
  getVivaClient, isVivaPaymentRef, sessionFromVivaRef, vivaRefFromSession, toCents,
  VivaFeeGuardError, type VivaSession,
} from './viva'
import { ensureTerminalLocation, createTerminalPaymentIntent, cancelTerminalPaymentIntent, fetchPaymentIntentState } from './stripe'
import { stripeApplicationFee } from './payment-providers/fee-policy'
import { stripeAccountForSite } from './payment-providers/stripe-account'

/** sunbed-rental service code, shared with the QR/Mollie card-collect cascade lookup. */
const VIVA_SERVICE_CODE = 'sunbed-rental'

/**
 * The per-sale fee on a card payment taken at the venue (Viva terminal, Tap to Pay) — the same
 * cascade, launch-offer waiver, per-payment rule and cap reservation as the QR/Mollie collect
 * (`createReservationMolliePayment`), so `processConfirmedReservation` reads back exactly this
 * amount under the same `reservation:<id>` key. Founder decision 2026-11-27 (it was 0 under
 * CR-002 M-68).
 */
async function cardPresentCommission(r: Loaded, ctx: FeeContext, amount: number): Promise<number> {
  const { site, partnerAccount, settings } = ctx
  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const fee = chargeableServiceFee(
    resolveServiceFee(site.serviceFees, partnerAccount?.serviceFees ?? [], settings?.serviceFees ?? [], VIVA_SERVICE_CODE, tier),
    partnerAccount,
    r.createdAt,
  )
  return cappedCommission('reserve', {
    siteId: r.siteId,
    serviceCode: VIVA_SERVICE_CODE,
    fee,
    partnerAccount,
    uncapped: serviceFeeForPayment(fee, { total: amount }),
    sourceKey: capSourceKey('reservation', r.id),
  })
}

/** Default window `runCollectAbandonCard` polls `getSession` for after an abort
 * that doesn't resolve synchronously (raced the card read). Overridable via
 * `opts.collect.abortPollMs` — tests set this near-zero to stay fast. */
const DEFAULT_ABORT_POLL_MS = 8_000
const ABORT_POLL_INTERVAL_MS = 1_000

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ApplyOpts {
  /** Target seats for subset events (unreserve.seat, split.subset, …). */
  itemIds?: string[]
  /** Cash-settlement variant of an event (convert cash vs card). */
  cash?: boolean
  /** Staff-entered amount for staff.settle (falls back to paymentAmount). */
  amount?: number
  /**
   * Worker attribution for till writes (already resolved by the caller):
   * settle entries AND refund counter-entries (Option B — the refunder's
   * drawer pays out, not the original collector's).
   */
  employeeId?: string | null
  /** Injectable clock for tests. */
  now?: Date
  /**
   * The provider ref the event is ABOUT (`pay.fail` from a webhook / poll names the payment that
   * failed). When given and it differs from the reservation's CURRENT `paymentRef`, the event is
   * stale (a superseded attempt): rejected with reason 'stale ref', nothing is written (track 036
   * G3). Omitted = today's behaviour.
   */
  ref?: string
  /**
   * Collect-flow context (collect.start / collect.abandon). The redirect URL
   * embeds the anonId the MACHINE mints, so the caller passes a builder, not a
   * string. `demo` short-circuits the provider with a pi_demo ref.
   */
  collect?: {
    demo?: boolean
    buildRedirectUrl?: (anonId: string) => string
    /** Mollie only (ignored on Stripe / Viva). Pass this OR `consumerAppUrl`. */
    webhookUrl?: string
    /** Consumer app origin; the Mollie webhook URL is derived from it when `webhookUrl` is absent. */
    consumerAppUrl?: string
    /** 'card' routes collect.start/abandon through the Viva rows (cardPresent
     * condition) instead of QR/Mollie. Defaults to 'qr'. */
    method?: 'qr' | 'card' | 'tap-to-pay'
    /** Required for a 'card' collect.start — the paired Viva Cloud Terminal
     * device (`VivaTerminal.terminalId`). Also accepted on collect.abandon so
     * the executor can resolve the terminal's `cashRegisterId` for abort;
     * when omitted on abandon, `cancelReservationVivaPayment` falls back to
     * the site's terminals (unambiguous only when there is exactly one). */
    terminalId?: string
    /** Override the abort-then-poll window (ms) on a card collect.abandon
     * whose abort didn't resolve synchronously. Default 8000; tests pass a
     * small value to stay fast. */
    abortPollMs?: number
  }
  /**
   * Provider-refund handler for user.cancel (the providerRefund effect). The
   * provider abstraction lives app-side; the MACHINE decides whether a refund
   * is required (paid state + real paymentRef) and orchestrates order: refund
   * BEFORE the status write — a refund failure aborts the cancel.
   */
  refund?: () => Promise<void>
}

export type ApplyResult =
  | { outcome: 'applied'; transition: TransitionSpec; state: CompoundState; newReservationId?: string; data?: Record<string, unknown> }
  | { outcome: 'rejected'; state: CompoundState; event: EventName; reason: string }
  | { outcome: 'conflict' }
  | { outcome: 'not_found' }
  | { outcome: 'unsupported'; effect: EffectKey; event: EventName }
  /** A provider-side effect failed AFTER guards passed; local state was reverted/kept safe. */
  | {
      outcome: 'effect-failed'; effect: EffectKey; event: EventName; error: string
      /** A payment is already in flight for this walk-in (another request owns it): nothing was written. */
      inProgress?: boolean
      /** The walk-in carried a rollback marker and the failed collect UNDID the seating: the row may no longer exist. */
      rolledBack?: RollbackKind
    }

/** Effects this slice can execute. Everything else ⇒ outcome 'unsupported'. */
const IMPLEMENTED: ReadonlySet<EffectKey> = new Set<EffectKey>([
  'dayRow', 'deleteRow', 'tillRecord', 'tillVoid', 'tillPartition', 'receiptIssue',
  'creditNoteIssue', 'clearPaymentRef', 'conflictRecheck',
  'seatDisconnect', 'seatPartition', 'amountRepartition', 'lineageLink', 'dayRowClone',
  // Collect flow (P4 slice e). setPaymentRef/email are satisfied INSIDE their
  // composite executors (mollieCreate/demo write the ref; invoiceOnline emails).
  'amountFromDb', 'mintAnonId', 'mollieCreate', 'setPaymentRef',
  'reverifyOnce', 'mollieCancel', 'invoiceOnline', 'email', 'providerRefund',
  'vivaSale', 'vivaAbort', 'stripeTerminalIntent', 'stripeTerminalCancel',
  'collectRollback',
])

// ─── Loading ─────────────────────────────────────────────────────────────────

interface Loaded {
  id: string
  siteId: string
  userId: string
  status: string
  operationalStatus: string
  isComp: boolean | null
  from: Date
  to: Date
  createdAt: Date
  checkedInAt: Date | null
  departedAt: Date | null
  refundedAt: Date | null
  paymentAmount: number | null
  paymentRef: string | null
  anonId: string | null
  guestName: string | null
  employeeId: string | null
  /** Parsed `Reservation.collectRollback` (null = legacy row / not a marked card walk-in). */
  collectRollback: CollectRollback | null
  items: { id: string; price: number | null }[]
  tillEntries: { id: string; amount: number; settledAt: Date; employeeId: string | null; voidedAt: Date | null }[]
  site: { type: string | null; price: number | null; timeZone: string | null; locationLat: string | null; locationLng: string | null }
  todayOp: string | null
  todayDate: Date
  siteTz: SiteTimezone
}

async function load(reservationId: string): Promise<Loaded | null> {
  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: {
      id: true, siteId: true, userId: true, status: true, operationalStatus: true,
      isComp: true, from: true, to: true, createdAt: true, checkedInAt: true,
      departedAt: true, refundedAt: true, paymentAmount: true, paymentRef: true,
      anonId: true, guestName: true, employeeId: true, collectRollback: true,
      items: { select: { id: true, price: true } },
      tillEntries: { select: { id: true, amount: true, settledAt: true, employeeId: true, voidedAt: true } },
      site: { select: { type: true, price: true, timeZone: true, locationLat: true, locationLng: true } },
    },
  })
  if (!r) return null
  const siteTz: SiteTimezone = {
    timeZone: r.site.timeZone,
    latitude: r.site.locationLat ? parseFloat(r.site.locationLat) : undefined,
    longitude: r.site.locationLng ? parseFloat(r.site.locationLng) : undefined,
  }
  const todayDate = new Date(siteDayKey(siteTz))
  const today = await prisma.reservationDay.findUnique({
    where: { reservationId_date: { reservationId, date: todayDate } },
    select: { operationalStatus: true },
  })
  return { ...r, collectRollback: parseCollectRollback(r.collectRollback), todayOp: today?.operationalStatus ?? null, todayDate, siteTz }
}

// ─── Facts (auto-computed conditions — callers supply intent, never facts) ────

function computeConditions(r: Loaded, opts: ApplyOpts, now: Date): Condition[] {
  const conds: Condition[] = []
  const { start: dayStart, end: dayEnd } = siteDayBounds(r.siteTz, now)

  if (r.to > dayEnd) conds.push('hasFutureDays')
  else conds.push('lastDay')

  const departedAt = r.departedAt
  if (departedAt && departedAt >= dayStart && departedAt <= dayEnd) conds.push('sameCivilDay')

  if (r.to < now) conds.push('expired')
  if (now.getTime() - r.createdAt.getTime() > 15 * 60 * 1000) conds.push('stale15m')
  if (now.getTime() - r.createdAt.getTime() > 24 * 60 * 60 * 1000) conds.push('stale24h')

  if (r.refundedAt) conds.push('refundedAt')
  if (opts.cash) conds.push('cash')

  // cardPresent is a FACT: opts.collect.method on collect.start, or the
  // stored paymentRef's prefix on collect.abandon/pay.fail (the caller may
  // not repeat `method` on abandon — the ref itself already says which rail).
  if (opts.collect?.method === 'card' || isVivaPaymentRef(r.paymentRef)) {
    conds.push('cardPresent')
  }
  // tapToPay (Stripe Terminal) — same fact shape; a stripe_pi_ ref is never a Viva ref.
  if (opts.collect?.method === 'tap-to-pay' || isStripeTerminalRef(r.paymentRef)) {
    conds.push('tapToPay')
  }

  // Rollback marker (founder 2026-12-17): what undoing a failed card collect means for this row.
  if (r.collectRollback) {
    conds.push(r.collectRollback.mode === 'restoreHold' ? 'rollbackHold' : 'rollbackDelete')
  }

  // subset is a FACT about opts.itemIds vs the reservation's seats
  if (opts.itemIds && opts.itemIds.length > 0) {
    const seatIds = new Set(r.items.map((i) => i.id))
    const allBelong = opts.itemIds.every((id) => seatIds.has(id))
    if (allBelong && opts.itemIds.length < r.items.length) conds.push('subset')
  }
  return conds
}

// ─── Shared executors ────────────────────────────────────────────────────────

/**
 * Day-row transition: upsert today's ReservationDay AND mirror onto the legacy
 * parent columns in one transaction (P2002-retried — Prisma upsert races under
 * concurrent RSC renders). Mirrors partner reservation-day.ts semantics.
 */
async function dayRowTransition(
  r: Loaded,
  op: string,
  stamps: { checkedInAt?: Date | null; departedAt?: Date | null },
  statusOverride?: string,
): Promise<void> {
  const run = () =>
    prisma.$transaction([
      prisma.reservationDay.upsert({
        where: { reservationId_date: { reservationId: r.id, date: r.todayDate } },
        create: {
          reservationId: r.id,
          date: r.todayDate,
          operationalStatus: op,
          checkedInAt: stamps.checkedInAt ?? null,
          departedAt: stamps.departedAt ?? null,
        },
        update: {
          operationalStatus: op,
          ...(stamps.checkedInAt !== undefined ? { checkedInAt: stamps.checkedInAt } : {}),
          ...(stamps.departedAt !== undefined ? { departedAt: stamps.departedAt } : {}),
        },
      }),
      prisma.reservation.update({
        where: { id: r.id },
        data: {
          operationalStatus: op,
          ...(stamps.checkedInAt !== undefined ? { checkedInAt: stamps.checkedInAt } : {}),
          ...(stamps.departedAt !== undefined ? { departedAt: stamps.departedAt } : {}),
          ...(statusOverride ? { status: statusOverride } : {}),
        },
      }),
    ])
  try {
    await run()
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') { await run(); return }
    throw err
  }
}

/** Occupancy timestamps per target occ. */
function stampsFor(occ: string, now: Date): { checkedInAt?: Date | null; departedAt?: Date | null } {
  switch (occ) {
    case 'present': return { checkedInAt: now, departedAt: null }
    case 'expected': return { checkedInAt: null, departedAt: null }
    case 'departed': return { departedAt: now }
    default: return {}
  }
}

/** PARTNER-only cash receipt — non-blocking, idempotent (track 015 precedent). */
async function issueReceipt(reservationId: string): Promise<void> {
  try {
    await processConfirmedReservation(reservationId, { skipCommission: true, skipEmail: true })
  } catch (e) {
    console.error('[reservation-machine] cash receipt', reservationId, e)
  }
}

/**
 * Credit note against the reservation's cash receipt — non-blocking, same
 * precedent as the receipt itself: the till void is the source of truth for
 * the refund; the credit note is the fiscal audit trail (I2). 'no-receipt' is
 * a normal skip (money was settled but the receipt issue had failed / predates
 * track 015) — logged for reconciliation, never an error.
 */
async function issueCreditNote(reservationId: string, amount: number): Promise<void> {
  try {
    const result = await issueCashCreditNote(reservationId, { amount })
    if (result.status === 'skipped') {
      console.warn(`[reservation-machine] creditNoteIssue skipped (${result.reason})`, reservationId)
    }
  } catch (e) {
    console.error('[reservation-machine] creditNoteIssue', reservationId, e)
  }
}

/**
 * I4 defense: a row with ANY till entry (voided included — refund history) or
 * invoice must never be hard-deleted, whatever the table says.
 */
async function violatesI4(r: Loaded): Promise<boolean> {
  if (r.tillEntries.length > 0) return true
  const invoice = await prisma.invoice.findFirst({ where: { reservationId: r.id }, select: { id: true } })
  return invoice !== null
}

/** Venue-local, today-window conflict recheck on the reservation's seats (excluding self). */
async function hasSeatConflict(r: Loaded, now: Date): Promise<boolean> {
  const { start, end } = siteDayBounds(r.siteTz, now)
  const endOfToday = end
  const conflict = await prisma.reservation.findFirst({
    where: {
      siteId: r.siteId,
      status: { in: BLOCKING_STATUSES as string[] },
      from: { lte: end },
      to: { gte: start },
      items: { some: { id: { in: r.items.map((i) => i.id) } } },
      id: { not: r.id },
      NOT: {
        operationalStatus: { in: [OP_DEPARTED, OP_NO_SHOW] },
        to: { lte: endOfToday },
      },
    },
    select: { id: true },
  })
  return conflict !== null
}

/** Per-seat price weights (DB prices only — I7). */
function seatWeights(items: { price: number | null }[], sitePrice: number | null): number[] {
  return items.map((i) => (i.price ?? null) || sitePrice || 0)
}

/**
 * Which of the reservation's ACTIVE till entries are already CLOSED — swept
 * into a TillClose hand-in by their worker. Option B (2026-08-12): a closed
 * entry is immutable history; refunding it appends a NEGATIVE counter-entry
 * (settledAt = now, attributed to the REFUNDER) instead of voiding — so
 * yesterday's day reports and close snapshots stay frozen, and today's drawer
 * shows the cash going out. Open entries (incl. unclosed carry-over — the cash
 * is still in the drawer) keep void semantics. Entries with no employee are
 * never swept by a close (TillClose is per-employee) ⇒ always open.
 */
async function closedEntryIds(
  r: Loaded,
): Promise<Set<string>> {
  const active = r.tillEntries.filter((e) => e.voidedAt === null && e.employeeId)
  const employeeIds = [...new Set(active.map((e) => e.employeeId!))]
  if (employeeIds.length === 0) return new Set()
  const closes = await prisma.tillClose.groupBy({
    by: ['employeeId'],
    where: { siteId: r.siteId, employeeId: { in: employeeIds } },
    _max: { closedAt: true },
  })
  const lastClose = new Map(closes.map((c) => [c.employeeId, c._max.closedAt!]))
  return new Set(
    active
      .filter((e) => {
        const lc = lastClose.get(e.employeeId!)
        return lc !== undefined && e.settledAt <= lc
      })
      .map((e) => e.id),
  )
}

// ─── Composite executor: seat split (seatPartition / lineage) ────────────────

// ─── Composite executor: seat split (seatPartition / lineage) ────────────────

/**
 * Split a strict subset of seats into a NEW reservation of the same state.
 * Executes: seatPartition + amountRepartition + tillPartition (settled rows) +
 * lineageLink + dayRowClone, atomically. This is the B1 fix: money follows
 * the seats (I1), receipts stay with the lineage (I2 is checked lineage-wide).
 */
async function runSplit(r: Loaded, row: TransitionSpec, opts: ApplyOpts): Promise<{ newReservationId: string }> {
  const subsetIds = opts.itemIds!
  const subsetItems = r.items.filter((i) => subsetIds.includes(i.id))
  const remainingItems = r.items.filter((i) => !subsetIds.includes(i.id))

  const weights = [
    seatWeights(remainingItems, r.site.price).reduce((s, w) => s + w, 0),
    seatWeights(subsetItems, r.site.price).reduce((s, w) => s + w, 0),
  ]
  const [remainingAmount, subsetAmount] = partitionAmount(r.paymentAmount ?? 0, weights) as [number, number]

  const withTill = row.effects.includes('tillPartition')
  const activeEntries = r.tillEntries.filter((e) => e.voidedAt === null)

  const newId = await prisma.$transaction(async (tx) => {
    // 1. seatPartition: disconnect subset; amountRepartition on the original.
    await tx.reservation.update({
      where: { id: r.id },
      data: { paymentAmount: remainingAmount, items: { disconnect: subsetIds.map((id) => ({ id })) } },
    })

    // 2. Create the lineage row — same stored state, attribution copied.
    const created = await tx.reservation.create({
      data: {
        siteId: r.siteId,
        userId: r.userId,
        type: 'days',
        status: r.status,
        operationalStatus: r.operationalStatus,
        checkedInAt: r.checkedInAt,
        from: r.from,
        to: r.to,
        paymentAmount: subsetAmount,
        ...(r.employeeId ? { employeeId: r.employeeId } : {}),
        ...(r.guestName ? { guestName: r.guestName } : {}),
        // lineageLink: conservation invariants (I1/I2) are checked across a lineage.
        splitFromId: r.id,
        // The seats keep the card walk-in's rollback: each part undoes the same way if its payment fails.
        ...(r.collectRollback ? { collectRollback: r.collectRollback as unknown as Prisma.InputJsonValue } : {}),
        items: { connect: subsetIds.map((id) => ({ id })) },
      },
      select: { id: true },
    })

    // 3. tillPartition (I1): void each active entry, recreate per-part entries
    //    preserving settledAt + employee. Sum is preserved exactly per entry.
    //    NOTE: the Option-B closed-entry hybrid deliberately does NOT apply to
    //    splits — no cash moves here; the re-attribution preserves value per
    //    (worker, settledAt), so day reports and close snapshots are unchanged.
    if (withTill && activeEntries.length > 0) {
      const now = opts.now ?? new Date()
      for (const entry of activeEntries) {
        const [keepAmt, moveAmt] = partitionAmount(entry.amount, weights) as [number, number]
        await tx.tillEntry.update({ where: { id: entry.id }, data: { voidedAt: now } })
        if (keepAmt > 0) {
          await tx.tillEntry.create({
            data: { siteId: r.siteId, reservationId: r.id, employeeId: entry.employeeId, amount: keepAmt, settledAt: entry.settledAt },
          })
        }
        if (moveAmt > 0) {
          await tx.tillEntry.create({
            data: { siteId: r.siteId, reservationId: created.id, employeeId: entry.employeeId, amount: moveAmt, settledAt: entry.settledAt },
          })
        }
      }
    }

    // 4. dayRowClone: copy today's row (if any) onto the lineage row.
    const todayRow = await tx.reservationDay.findUnique({
      where: { reservationId_date: { reservationId: r.id, date: r.todayDate } },
    })
    if (todayRow) {
      await tx.reservationDay.create({
        data: {
          reservationId: created.id,
          date: r.todayDate,
          operationalStatus: todayRow.operationalStatus,
          checkedInAt: todayRow.checkedInAt,
          departedAt: todayRow.departedAt,
        },
      })
    }

    return created.id
  })

  return { newReservationId: newId }
}

// ─── Composite executor: seat disconnect (unreserve.seat) ────────────────────

/** Free a subset of seats; the reservation survives with the remaining seats. */
async function runSeatDisconnect(r: Loaded, row: TransitionSpec, opts: ApplyOpts): Promise<void> {
  const freedIds = opts.itemIds!
  const remainingItems = r.items.filter((i) => !freedIds.includes(i.id))
  const freedItems = r.items.filter((i) => freedIds.includes(i.id))

  const weights = [
    seatWeights(remainingItems, r.site.price).reduce((s, w) => s + w, 0),
    seatWeights(freedItems, r.site.price).reduce((s, w) => s + w, 0),
  ]
  const [remainingAmount, freedAmount] = partitionAmount(r.paymentAmount ?? 0, weights) as [number, number]

  const withTill = row.effects.includes('tillPartition')
  const activeEntries = r.tillEntries.filter((e) => e.voidedAt === null)
  const now = opts.now ?? new Date()
  const closed = withTill ? await closedEntryIds(r) : new Set<string>()

  await prisma.$transaction(async (tx) => {
    await tx.reservation.update({
      where: { id: r.id },
      data: { paymentAmount: remainingAmount, items: { disconnect: freedIds.map((id) => ({ id })) } },
    })
    // The freed seats' cash leaves the drawer. Option B hybrid (2026-08-12):
    // OPEN entry → void + recreate only the kept share (original semantics);
    // CLOSED entry → immutable — append a negative counter-entry for the freed
    // share today, attributed to the refunder.
    if (withTill && activeEntries.length > 0) {
      for (const entry of activeEntries) {
        const [keepAmt, freedAmt] = partitionAmount(entry.amount, weights) as [number, number]
        if (closed.has(entry.id)) {
          if (freedAmt > 0) {
            await tx.tillEntry.create({
              data: {
                siteId: r.siteId, reservationId: r.id,
                employeeId: opts.employeeId ?? null,
                amount: -freedAmt, settledAt: now,
              },
            })
          }
        } else {
          await tx.tillEntry.update({ where: { id: entry.id }, data: { voidedAt: now } })
          if (keepAmt > 0) {
            await tx.tillEntry.create({
              data: { siteId: r.siteId, reservationId: r.id, employeeId: entry.employeeId, amount: keepAmt, settledAt: entry.settledAt },
            })
          }
        }
      }
    }
  })

  if (row.effects.includes('creditNoteIssue')) await issueCreditNote(r.id, freedAmount)
}


// ─── Collect rollback (founder 2026-12-17) ───────────────────────────────────

type RollbackOutcome = RollbackKind | 'kept' | 'changed' | 'blocked'

/**
 * Undo a MARKED card walk-in whose payment did not succeed, so the sunbed is exactly as it was
 * before the attempt. Reloads the row and acts by marker mode, always as a COMPARE-AND-SET on the
 * status / ref the decision was made from (a concurrent confirm wins: 'changed').
 *
 *   delete          -> the row is deleted (day rows cascade; the seat is bookable again)
 *   mergeIntoHold   -> the row is deleted and its seats reconnect to the parent hold (if it is
 *                      still a hold; otherwise the seats are simply free)
 *   restoreHold     -> the converted hold is restored field by field
 *
 * 'kept': the row has till / invoice / F&B-order history, so it must not disappear - the caller
 * falls back to the legacy unsettled revert. 'blocked': an unpaid row still has an open checkout
 * the provider could not be asked about / reports paid - nothing is written (the sweep retries).
 * Never drops a payable with an open checkout: stray attempts are abandoned FIRST
 * (`abandonCheckout`); a late payment of an abandoned attempt is refunded in full by
 * `confirmPaidByRef` (the payable no longer holds the ref), never revived.
 */
async function rollbackMarked(reservationId: string): Promise<RollbackOutcome> {
  const r = await load(reservationId)
  if (!r) return 'changed'
  const marker = r.collectRollback
  if (!marker) return 'kept'

  if (!r.paymentRef) {
    const verdict = (await abandonCheckout('reservation', [r.id]))[r.id]
    if (verdict?.verdict !== 'deletable') return 'blocked'
  }
  if ((await violatesI4(r)) || (await prisma.order.count({ where: { reservationId: r.id } })) > 0) return 'kept'

  const where = {
    id: r.id,
    status: r.status,
    paymentRef: r.paymentRef,
    NOT: { collectRollback: { equals: Prisma.DbNull } },
  }

  if (marker.mode === 'restoreHold') {
    const h = marker.hold
    const restored = await prisma.$transaction(async (tx) => {
      const res = await tx.reservation.updateMany({
        where,
        data: {
          status: RESERVATION_HELD,
          operationalStatus: OP_EXPECTED,
          to: new Date(h.to),
          checkedInAt: h.checkedInAt ? new Date(h.checkedInAt) : null,
          departedAt: null,
          paymentAmount: h.paymentAmount,
          guestName: h.guestName,
          employeeId: h.employeeId,
          paymentRef: null,
          guestServiceFee: null,
          anonId: null, // minted by the QR collect; a staff hold never has one
          collectRollback: Prisma.DbNull,
        },
      })
      if (res.count === 0) return false
      await tx.reservationDay.updateMany({
        where: { reservationId: r.id, date: r.todayDate },
        data: { operationalStatus: OP_EXPECTED, checkedInAt: null, departedAt: null },
      })
      return true
    })
    return restored ? 'restored' : 'changed'
  }

  const seatIds = r.items.map((i) => i.id)
  const deleted = await prisma.$transaction(async (tx) => {
    const res = await tx.reservation.deleteMany({ where })
    if (res.count === 0) return false
    if (marker.mode === 'mergeIntoHold' && seatIds.length > 0) {
      const parent = await tx.reservation.findUnique({ where: { id: marker.parentId }, select: { status: true } })
      if (parent?.status === RESERVATION_HELD) {
        await tx.reservation.update({
          where: { id: marker.parentId },
          data: { items: { connect: seatIds.map((id) => ({ id })) } },
        })
      }
    }
    return true
  })
  return deleted ? (marker.mode === 'mergeIntoHold' ? 'merged' : 'deleted') : 'changed'
}

type RevertResult = { paymentStatus: 'cash' | 'rolled-back' | 'complete' | 'processing'; rollback?: RollbackKind }

/**
 * A collect ended WITHOUT payment (declined / expired / abandoned): close its attempt, then either
 * undo the seating (marked card walk-in) or - legacy rows, or a marked row with money history -
 * fall back to the unsettled cash walk-in. Every non-success end of a collect goes through here.
 */
async function revertCollect(
  r: Loaded,
  closeAs: typeof ATTEMPT_ABANDONED | typeof ATTEMPT_FAILED = ATTEMPT_ABANDONED,
): Promise<RevertResult> {
  if (r.paymentRef) await closeAttemptByRef(r.paymentRef, closeAs)
  if (r.collectRollback) {
    const out = await rollbackMarked(r.id)
    if (out === 'deleted' || out === 'merged' || out === 'restored') return { paymentStatus: 'rolled-back', rollback: out }
    if (out === 'blocked') return { paymentStatus: 'processing' }
    if (out === 'changed') {
      // Lost a race: a confirm that landed first wins; anything else is someone else's move.
      const now = await prisma.reservation.findUnique({ where: { id: r.id }, select: { status: true } })
      return { paymentStatus: now?.status === RESERVATION_COMPLETE ? 'complete' : now ? 'processing' : 'rolled-back' }
    }
    // 'kept' -> legacy revert below
  }
  await prisma.reservation.update({
    where: { id: r.id },
    data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
  })
  return { paymentStatus: 'cash' }
}

// ─── Composite executor: collect.start (QR payment for a cash walk-in) ───────

/**
 * Begin collecting an online payment for an UNSETTLED cash walk-in (the table
 * guarantees the pre-state — a settled walk-in is a reject cell, D6).
 * amountFromDb (never a client value, I7) → mintAnonId (the payer's browser
 * capability) → demo ref OR Mollie create (the reservation-payment helper
 * writes paymentRef + processing itself). A provider failure REVERTS to the
 * unsettled cash walk-in — the seat is never stranded.
 */
async function runCollectStart(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
): Promise<ApplyResult> {
  const res = await runCollectStartInner(r, state, row, opts)
  // A collect that could not be started leaves a MARKED card walk-in as it was before (founder
  // 2026-12-17): the legs above already reverted their own writes to the unsettled walk-in, which
  // is rolled back here. An in-flight payment owned by another request is left alone.
  if (res.outcome === 'effect-failed' && !res.inProgress && r.collectRollback) {
    const out = await revertCollect(r, ATTEMPT_FAILED)
    if (out.rollback) return { ...res, rolledBack: out.rollback }
  }
  return res
}

async function runCollectStartInner(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
): Promise<ApplyResult> {
  const collect = opts.collect ?? {}

  // amountFromDb — the walk-in pricing rule (per-seat price ?? site price × civil days)
  const days = Math.max(1, Math.round((r.to.getTime() - r.from.getTime()) / 86_400_000))
  const perDay = r.items.reduce((s, it) => s + ((it.price ?? null) || r.site.price || 0), 0)
  const amount = perDay * days
  if (r.site.type !== 'paid' || amount <= 0) {
    return { outcome: 'rejected', state, event: row.event, reason: 'nothing to charge for this reservation' }
  }

  // Card-present (Viva): no anonId (nothing for the guest's browser). Demo
  // stays on the QR/demo path below REGARDLESS of method — a demo card
  // collect still mints a pi_demo_ ref, per the collect flow's existing
  // "demo short-circuits the provider" contract.
  if (collect.method === 'card' && !collect.demo) {
    await prisma.reservation.update({ where: { id: r.id }, data: { paymentAmount: amount } })
    return runCollectStartCard(r, state, row, opts, amount)
  }

  // Tap to Pay (Stripe Terminal): same no-anonId rule and demo carve-out as the card rail.
  if (collect.method === 'tap-to-pay' && !collect.demo) {
    await prisma.reservation.update({ where: { id: r.id }, data: { paymentAmount: amount } })
    return runCollectStartTapToPay(r, state, row, amount, opts)
  }

  // mintAnonId + persist the DB-computed amount (non-state columns — direct write).
  const anonId = r.anonId ?? randomUUID()
  await prisma.reservation.update({
    where: { id: r.id },
    data: { paymentAmount: amount, ...(r.anonId ? {} : { anonId }) },
  })

  if (collect.demo) {
    // Same guest-fee snapshot as a real rail, so the demo flows through the identical invoicing path.
    const gc = await guestChargeForReservation(r.id)
    await prisma.reservation.update({
      where: { id: r.id },
      data: {
        paymentRef: `pi_demo_${(opts.now ?? new Date()).getTime()}`,
        status: RESERVATION_PROCESSING,
        guestServiceFee: gc.fee,
      },
    })
    return {
      outcome: 'applied', transition: row, state,
      data: { amount, guestServiceFee: gc.fee, guestTotal: gc.guestTotal, demo: true },
    }
  }

  if (!collect.buildRedirectUrl) {
    return { outcome: 'effect-failed', effect: 'mollieCreate', event: row.event, error: 'redirect/webhook URL not configured' }
  }

  // Provider-neutral: the site's effective rail (Mollie / Stripe / Viva) creates the checkout. The
  // webhook URL is Mollie-only; callers may pass it (or the consumer app origin) regardless.
  const created = await createCollectCheckout(
    r.siteId,
    { kind: 'reservation', reservationId: r.id },
    {
      redirectUrl: collect.buildRedirectUrl(anonId),
      webhookUrl: collect.webhookUrl,
      consumerAppUrl: collect.consumerAppUrl,
    },
  )
  if (created.status === 'error' && created.reason === 'in_progress') {
    // Another request owns the live payment for this walk-in: leave its state alone.
    return { outcome: 'effect-failed', effect: 'mollieCreate', event: row.event, error: created.error, inProgress: true }
  }
  if (created.status === 'error' && created.reason === 'not_configured') {
    // Nothing was called or written: still the unsettled cash walk-in.
    return { outcome: 'effect-failed', effect: 'mollieCreate', event: row.event, error: created.error }
  }
  if (created.status === 'error') {
    // A provider error marks the walk-in payment_failed; it must stay a CASH walk-in (the guest is
    // on the bed) - revert, never strand. Mollie: unconditional (its creator owns the write). Other
    // rails: only a row the failed checkout moved to payment_failed, so a ref/status that belongs to
    // somebody else (e.g. "payment already created") is never wiped.
    await prisma.reservation.updateMany({
      where: { id: r.id, ...(created.provider === 'mollie' ? {} : { status: RESERVATION_PAYMENT_FAILED }) },
      data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
    })
    return { outcome: 'effect-failed', effect: 'mollieCreate', event: row.event, error: created.error || 'payment creation failed' }
  }

  // Display values only (the fee was reserved and snapshotted by createReservationMolliePayment).
  const shown = await guestChargeForReservation(r.id, { mode: 'preview' })
  return {
    outcome: 'applied', transition: row, state,
    data: { amount, guestServiceFee: shown.fee, guestTotal: shown.guestTotal, checkoutUrl: created.checkoutUrl, provider: created.provider },
  }
}

/**
 * Card-present collect.start (Viva Cloud Terminal). Requires a paired
 * `VivaTerminal` on this site and a connected `vivaMerchantId`. The ISV fee is
 * the per-sale fee (`cardPresentCommission`); the client's shared
 * `assertValidIsvFee` (VivaFeeGuardError) guards 0 <= fee < amount. On any failure the
 * reservation REVERTS to the unsettled cash walk-in, mirroring the Mollie branch.
 */
async function runCollectStartCard(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
  amount: number,
): Promise<ApplyResult> {
  const terminalId = opts.collect?.terminalId
  if (!terminalId) {
    return { outcome: 'effect-failed', effect: 'vivaSale', event: row.event, error: 'terminalId not supplied' }
  }
  const terminal = await prisma.vivaTerminal.findUnique({ where: { terminalId } })
  if (!terminal || terminal.siteId !== r.siteId) {
    return { outcome: 'effect-failed', effect: 'vivaSale', event: row.event, error: 'Viva terminal not found for this site' }
  }

  const ctx = await loadFeeContext(r.siteId, VIVA_SERVICE_CODE)
  const { site, partnerAccount } = ctx
  if (!partnerAccount?.vivaMerchantId) {
    return { outcome: 'effect-failed', effect: 'vivaSale', event: row.event, error: 'venue has not connected Viva' }
  }

  // The per-sale fee rides as the Viva ISV amount; `processConfirmedReservation` invoices the
  // same amount for `viva_` refs, so collected === invoiced. `isvDetails` also names the venue's
  // merchant (it routes the sale).
  // Track 035 (D3): card at the venue charges venue amount + fee; the fee is the ISV amount.
  const fee = await cardPresentCommission(r, ctx, amount)
  const guestAmount = guestTotal(amount, fee)
  const amountCents = toCents(guestAmount)
  const feeCents = toCents(fee)

  const sessionId = randomUUID()
  const seatCount = r.items.length
  const customerTrns = site.name ? `${site.name} · ${seatCount} seat${seatCount === 1 ? '' : 's'}` : 'Sunbnb'
  const ref = vivaRefFromSession(sessionId)

  // M3 WRITE-AHEAD (track 036 G5): we mint the session id ourselves, so the ref, the `processing`
  // status, the fee snapshot AND the attempt are all persisted BEFORE the terminal is told to
  // take a card. Whatever fails after `createSale` leaves a charged sale that is findable.
  const claim = await claimAttempt({
    provider: 'viva-terminal',
    kind: 'reservation',
    entityId: r.id,
    siteId: r.siteId,
    partnerAccountId: partnerAccount.userId,
    amount: guestAmount,
    guestServiceFee: fee,
    collect: true,
    now: opts.now,
  })
  if (claim.status === 'busy') {
    return { outcome: 'effect-failed', effect: 'vivaSale', event: row.event, error: 'A payment is already in progress for this reservation', inProgress: true }
  }
  const attemptId = claim.attempt.id
  try {
    await attachRef(attemptId, ref)
    await prisma.reservation.update({
      where: { id: r.id },
      data: { paymentRef: ref, status: RESERVATION_PROCESSING, guestServiceFee: fee },
    })
  } catch (e) {
    await releaseAttempt(attemptId)
    throw e
  }

  try {
    await getVivaClient().createSale({
      sessionId,
      terminalId,
      cashRegisterId: terminal.cashRegisterId,
      amount: amountCents,
      currencyCode: '978',
      merchantReference: r.id,
      customerTrns,
      isvDetails: { amount: feeCents, terminalMerchantId: partnerAccount.vivaMerchantId },
    })
  } catch (e) {
    await prisma.reservation.update({
      where: { id: r.id },
      data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
    })
    await releaseAttempt(attemptId)
    const message =
      e instanceof VivaFeeGuardError
        ? `ISV fee guard rejected the sale (fee ${feeCents}c vs amount ${amountCents}c): ${e.message}`
        : e instanceof Error ? e.message : 'Viva sale failed'
    return { outcome: 'effect-failed', effect: 'vivaSale', event: row.event, error: message }
  }

  return {
    outcome: 'applied', transition: row, state,
    data: { amount, guestServiceFee: fee, guestTotal: guestAmount, card: true, sessionId },
  }
}

/**
 * Tap to Pay collect.start (Stripe Terminal, direct charge on the connected account).
 * Fee = the per-sale fee (`cardPresentCommission`) + the Stripe processing pass-through
 * (`stripeApplicationFee`). Stripe tolerates a zero commission (launch offer, waived agreement);
 * the pass-through still applies. Any failure REVERTS to the unsettled cash walk-in.
 */
async function runCollectStartTapToPay(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  amount: number,
  opts: ApplyOpts,
): Promise<ApplyResult> {
  let attemptId: string | null = null
  const fail = async (error: string): Promise<ApplyResult> => {
    await prisma.reservation.update({
      where: { id: r.id },
      data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
    })
    if (attemptId) await releaseAttempt(attemptId)
    return { outcome: 'effect-failed', effect: 'stripeTerminalIntent', event: row.event, error }
  }

  const ctx = await loadFeeContext(r.siteId, VIVA_SERVICE_CODE)
  const { site, partnerAccount, settings } = ctx
  if (!partnerAccount?.stripeConnectChargesEnabled || !partnerAccount.stripeConnectAccountId) {
    return fail('venue has not connected Stripe')
  }
  const stripeAccount = partnerAccount.stripeConnectAccountId

  try {
    // Per-sale fee + processing pass-through; processConfirmedReservation invoices the same
    // commission (read back from the cap ledger) and the pass-through for `stripe_pi_` refs.
    const fee = await cardPresentCommission(r, ctx, amount)
    const guestAmount = guestTotal(amount, fee)
    const applicationFee = stripeApplicationFee(fee, guestAmount)

    const country = partnerAccount.country && partnerAccount.country.length === 2
      ? partnerAccount.country.toUpperCase()
      : (settings?.country ?? 'FI')
    const locationId = await ensureTerminalLocation(
      {
        id: site.id,
        name: site.name,
        stripeTerminalLocationId: site.stripeTerminalLocationId ?? null,
        address: partnerAccount.address,
        city: partnerAccount.city,
        postalCode: partnerAccount.postalCode,
        taxRegion: partnerAccount.taxRegion,
        country,
      },
      stripeAccount,
    )

    // The PaymentIntent id is minted by Stripe, so the ref cannot be written ahead; the claim is
    // taken first and its id is the Stripe idempotency key — a replayed create returns the SAME
    // intent instead of a second one (track 036 M3).
    const claim = await claimAttempt({
      provider: 'stripe-terminal',
      kind: 'reservation',
      entityId: r.id,
      siteId: r.siteId,
      partnerAccountId: partnerAccount.userId,
      amount: guestAmount,
      guestServiceFee: fee,
      collect: true,
      now: opts.now,
    })
    if (claim.status === 'busy') {
      return { outcome: 'effect-failed', effect: 'stripeTerminalIntent', event: row.event, error: 'A payment is already in progress for this reservation', inProgress: true }
    }
    attemptId = claim.attempt.id

    const seatCount = r.items.length
    const { paymentIntentId, clientSecret } = await createTerminalPaymentIntent({
      amount: guestAmount,
      applicationFee,
      stripeAccount,
      description: site.name ? `${site.name} · ${seatCount} seat${seatCount === 1 ? '' : 's'}` : 'Sunbnb',
      meta: { type: 'reservation', entityId: r.id, siteId: r.siteId, collect: true },
      idempotencyKey: attemptId,
    })

    // Attempt first, then the reservation (a crash between still leaves the PI findable by ref).
    await attachRef(attemptId, stripeTerminalRef(paymentIntentId))
    await prisma.reservation.update({
      where: { id: r.id },
      data: { paymentRef: stripeTerminalRef(paymentIntentId), status: RESERVATION_PROCESSING, guestServiceFee: fee },
    })
    return {
      outcome: 'applied',
      transition: row,
      state,
      data: {
        amount,
        guestServiceFee: fee,
        guestTotal: guestAmount,
        tapToPay: { paymentIntentId, clientSecret, stripeAccount, locationId, currency: 'eur' },
      },
    }
  } catch (e) {
    // Log the provider error server-side: callers map effect-failed to a generic message, so this
    // is the only place a misconfigured Location / key permission is visible (track 028).
    console.error('[collect.start tap-to-pay] Stripe setup failed for reservation', r.id, e instanceof Error ? e.message : e)
    return fail(e instanceof Error ? e.message : 'Stripe Tap to Pay setup failed')
  }
}

// ─── Composite executor: collect.abandon (operator closed the QR) ────────────

/**
 * Abandon an in-flight collection. reverifyOnce first — the payment may have
 * landed while the QR was closing; a paid race resolves as `pay.confirm` (the
 * returned transition is the CONFIRM row, honestly). Otherwise cancel at the
 * provider and REVERT to the unsettled cash walk-in.
 *
 * NEVER deletes, NEVER frees the seat (D5): abandon is a payment event and may
 * only touch the payment axis — freeing a bed is an explicit staff Unreserve.
 */
async function runCollectAbandon(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
): Promise<ApplyResult> {
  const asConfirm = (): ApplyResult => ({
    outcome: 'applied',
    transition: resolveTransition(state, 'pay.confirm') ?? row,
    state,
    data: { paymentStatus: 'complete' },
  })

  // Every non-success end goes through `revertCollect`: a marked card walk-in is rolled back
  // (founder 2026-12-17), anything else returns to the unsettled walk-in as before.
  const revertToCash = async (closeAs: typeof ATTEMPT_ABANDONED | typeof ATTEMPT_FAILED = ATTEMPT_ABANDONED): Promise<ApplyResult> => {
    const out = await revertCollect(r, closeAs)
    if (out.paymentStatus === 'complete') return asConfirm()
    return {
      outcome: 'applied', transition: row, state,
      data: { paymentStatus: out.paymentStatus, ...(out.rollback ? { rollback: out.rollback } : {}) },
    }
  }

  const fin = await reverifyAndFinalizeReservation(r.id)
  if (fin.settled === 'complete') return asConfirm()

  if (isVivaPaymentRef(r.paymentRef)) {
    return runCollectAbandonCard(r, state, row, opts, asConfirm, revertToCash)
  }

  if (isStripeTerminalRef(r.paymentRef)) {
    return runCollectAbandonTapToPay(r, state, row, opts, asConfirm, revertToCash)
  }

  const cancel = await cancelReservationMolliePayment(r.id)
  if (cancel.status === 'paid') {
    const fin2 = await reverifyAndFinalizeReservation(r.id)
    if (fin2.settled === 'complete') return asConfirm()
  }

  // canceled, error, or uncertain → a marked card walk-in is rolled back; a legacy row keeps the
  // bed as unsettled cash.
  return revertToCash()
}

/**
 * Poll `getSession` until it leaves `pending` or `deadline` passes. First call
 * always happens (even when `pollMs` is 0) — a session already resolved by
 * the time we ask (declined/aborted/approved) returns on the first check with
 * no wait, which is what keeps the fee-guard/immediate-marker tests fast; the
 * `pollMs` window only matters for a session still genuinely `pending`.
 */
async function pollVivaSession(sessionId: string, pollMs: number, now: Date): Promise<VivaSession> {
  const client = getVivaClient()
  const deadline = now.getTime() + pollMs
  let session = await client.getSession(sessionId)
  while (session.state === 'pending' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ABORT_POLL_INTERVAL_MS))
    session = await client.getSession(sessionId)
  }
  return session
}

/**
 * Card-present collect.abandon. Viva's abort only works BEFORE the card is
 * read (`cancelReservationVivaPayment`'s `error` status covers both "abort
 * failed" and "abort raced an in-progress read" — the http client's 200/409
 * both mean "go re-fetch the session"). On that ambiguity we poll rather than
 * revert: reverting a possibly-authorised card would strand a charge the
 * guest's bank thinks succeeded. This is the ONE deliberate divergence from
 * the Mollie abandon (which reverts unconditionally on anything but 'paid').
 */
async function runCollectAbandonCard(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
  asConfirm: () => ApplyResult,
  revertToCash: (closeAs?: typeof ATTEMPT_ABANDONED | typeof ATTEMPT_FAILED) => Promise<ApplyResult>,
): Promise<ApplyResult> {
  const sessionId = sessionFromVivaRef(r.paymentRef!)
  let cashRegisterId: string | undefined
  if (opts.collect?.terminalId) {
    const terminal = await prisma.vivaTerminal.findUnique({ where: { terminalId: opts.collect.terminalId } })
    cashRegisterId = terminal?.cashRegisterId
  }


  const cancel = await cancelReservationMolliePayment(r.id, cashRegisterId)
  if (cancel.status === 'paid') {
    const fin2 = await reverifyAndFinalizeReservation(r.id)
    if (fin2.settled === 'complete') return asConfirm()
  }
  if (cancel.status === 'canceled') return revertToCash()

  // abort errored or raced the card read (still 'pending' at the API) — poll
  // rather than guess. NEVER revert while the outcome is unresolved.
  const pollMs = opts.collect?.abortPollMs ?? DEFAULT_ABORT_POLL_MS
  const session = await pollVivaSession(sessionId, pollMs, opts.now ?? new Date())
  if (session.state === 'approved') {
    const fin3 = await reverifyAndFinalizeReservation(r.id)
    if (fin3.settled === 'complete') return asConfirm()
    // Viva says approved but our own re-verify didn't confirm yet — stay
    // processing rather than guess; the next poll/webhook will finalize it.
    return { outcome: 'applied', transition: row, state, data: { paymentStatus: 'processing' } }
  }
  if (session.state === 'declined' || session.state === 'aborted') return revertToCash(ATTEMPT_FAILED)

  // still pending (or unknown) after the poll window — stay processing, the
  // caller keeps polling. This is the divergence documented above.
  return { outcome: 'applied', transition: row, state, data: { paymentStatus: 'processing' } }
}

/**
 * Tap to Pay collect.abandon. Same invariant as the Viva card leg: never revert
 * while the PaymentIntent may still capture. 'paid' (tap landed first) finalizes;
 * 'canceled' reverts; 'error' (still processing / API failure) polls the PI.
 */
async function runCollectAbandonTapToPay(
  r: Loaded,
  state: CompoundState,
  row: TransitionSpec,
  opts: ApplyOpts,
  asConfirm: () => ApplyResult,
  revertToCash: (closeAs?: typeof ATTEMPT_ABANDONED | typeof ATTEMPT_FAILED) => Promise<ApplyResult>,
): Promise<ApplyResult> {
  const stillProcessing = (): ApplyResult =>
    ({ outcome: 'applied', transition: row, state, data: { paymentStatus: 'processing' } })

  const piId = stripeIdFromRef(r.paymentRef!)
  const stripeAccount = await stripeAccountForSite(r.siteId)
  if (!stripeAccount) return stillProcessing() // cannot ask Stripe — never guess

  const cancel = await cancelTerminalPaymentIntent(piId, stripeAccount)
  if (cancel === 'canceled') return revertToCash()
  if (cancel === 'paid') {
    const fin = await reverifyAndFinalizeReservation(r.id)
    return fin.settled === 'complete' ? asConfirm() : stillProcessing()
  }

  const pollMs = opts.collect?.abortPollMs ?? DEFAULT_ABORT_POLL_MS
  const deadline = (opts.now ?? new Date()).getTime() + pollMs
  let pi: Awaited<ReturnType<typeof fetchPaymentIntentState>> | null
  for (;;) {
    try { pi = await fetchPaymentIntentState(piId, stripeAccount) } catch { pi = null }
    if ((pi && pi.state !== 'pending') || Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, ABORT_POLL_INTERVAL_MS))
  }
  if (pi?.state === 'paid' || pi?.state === 'refunded') {
    const fin = await reverifyAndFinalizeReservation(r.id)
    return fin.settled === 'complete' ? asConfirm() : stillProcessing()
  }
  if (pi?.state === 'failed') return revertToCash(ATTEMPT_FAILED)
  return stillProcessing()
}

// ─── applyTransition ─────────────────────────────────────────────────────────

export async function applyTransition(
  reservationId: string,
  event: EventName,
  opts: ApplyOpts = {},
): Promise<ApplyResult> {
  const now = opts.now ?? new Date()
  const r = await load(reservationId)
  if (!r) return { outcome: 'not_found' }

  const state = deriveState({
    status: r.status,
    operationalStatus: r.operationalStatus,
    todayOperationalStatus: r.todayOp,
    isComp: r.isComp,
    settled: r.tillEntries.some((e) => e.voidedAt === null),
    // stayOver only matters for release derivation, not transition matching
    stayOver: undefined,
  })

  // G3 stale-ref guard: a failure event about a SUPERSEDED attempt (a late webhook / poll for an
  // old ref) must not wipe the live payment. Nothing is written except closing the old attempt.
  if (event === 'pay.fail' && opts.ref !== undefined && opts.ref !== r.paymentRef) {
    await closeAttemptByRef(opts.ref, ATTEMPT_FAILED)
    return { outcome: 'rejected', state, event, reason: 'stale ref' }
  }

  const conditions = computeConditions(r, opts, now)
  const row = resolveTransition(state, event, conditions)
  if (!row) return { outcome: 'rejected', state, event, reason: 'no matching transition (must-reject cell)' }

  const unimplemented = row.effects.find((e) => !IMPLEMENTED.has(e))
  if (unimplemented) return { outcome: 'unsupported', effect: unimplemented, event }

  // ── Composite flows ──
  if (event === 'pay.initiate') {
    // Demo variant only: stamp a pi_demo ref and advance to processing. The
    // REAL initiation is createReservationMolliePayment (a sanctioned writer)
    // — routing it through this event is the consumer create-payment route's
    // future migration, not silently skipping the provider call.
    if (!opts.collect?.demo) return { outcome: 'unsupported', effect: 'mollieCreate', event }
    const ref = `pi_demo_${now.getTime()}`
    // Same guest-fee snapshot as a real rail (track 035): without it the demo booking would be
    // invoiced as a legacy payable (B2B commission) instead of PARTNER + GUEST fee invoices.
    const gc = await guestChargeForReservation(r.id)
    await prisma.reservation.update({
      where: { id: r.id },
      data: { paymentRef: ref, status: RESERVATION_PROCESSING, guestServiceFee: gc.fee },
    })
    return { outcome: 'applied', transition: row, state, data: { paymentRef: ref } }
  }
  if (event === 'collect.start') {
    return runCollectStart(r, state, row, { ...opts, now })
  }
  if (event === 'collect.abandon') {
    return runCollectAbandon(r, state, row, { ...opts, now })
  }
  if (event === 'collect.rollback') {
    // Collecting: ask the provider first (paid confirms; otherwise close the checkout) - exactly the
    // abandon flow, which ends in `revertCollect`. Unsettled (the collect never started): no provider.
    if (state.pay === 'collecting') return runCollectAbandon(r, state, row, { ...opts, now })
    const out = await revertCollect(r, ATTEMPT_ABANDONED)
    return {
      outcome: 'applied', transition: row, state,
      data: { paymentStatus: out.paymentStatus, ...(out.rollback ? { rollback: out.rollback } : {}) },
    }
  }
  if (event === 'pay.fail' && row.effects.includes('collectRollback')) {
    const out = await revertCollect(r, ATTEMPT_FAILED)
    // A confirm (or any other move) won the compare-and-set: nothing was undone.
    if (out.paymentStatus === 'complete' || out.paymentStatus === 'processing') {
      return { outcome: 'rejected', state, event, reason: 'concurrent change' }
    }
    return {
      outcome: 'applied', transition: row, state,
      data: { paymentStatus: out.paymentStatus, ...(out.rollback ? { rollback: out.rollback } : {}) },
    }
  }
  if (row.effects.includes('seatPartition')) {
    const { newReservationId } = await runSplit(r, row, { ...opts, now })
    return { outcome: 'applied', transition: row, state, newReservationId }
  }
  if (row.effects.includes('seatDisconnect')) {
    await runSeatDisconnect(r, row, { ...opts, now })
    return { outcome: 'applied', transition: row, state }
  }

  // ── Simple flows, in contract order ──
  if (row.effects.includes('conflictRecheck')) {
    if (await hasSeatConflict(r, now)) return { outcome: 'conflict' }
  }

  if (row.post.deleted) {
    if (await violatesI4(r)) {
      return { outcome: 'rejected', state, event, reason: 'I4: row has till/invoice history — not deletable' }
    }
    await prisma.reservation.delete({ where: { id: r.id } })
    return { outcome: 'applied', transition: row, state }
  }

  // providerRefund (user.cancel): required only for a PAID state with a REAL
  // provider ref (demo refs have nothing to refund). Runs BEFORE the status
  // write; a throw here propagates and the cancel never happens.
  if (row.effects.includes('providerRefund')) {
    const needsRefund = state.pay === 'complete' && r.paymentRef && !isDemoPayment(r.paymentRef)
    if (needsRefund) {
      if (!opts.refund) {
        return { outcome: 'effect-failed', effect: 'providerRefund', event, error: 'refund handler not supplied' }
      }
      try {
        await opts.refund()
      } catch (e) {
        return { outcome: 'effect-failed', effect: 'providerRefund', event, error: e instanceof Error ? e.message : 'refund failed' }
      }
    }
  }

  // invoiceOnline (+ its confirmation email) — the idempotent invoice core owns
  // the status advance to complete; the generic post-write below is a no-op twin.
  if (row.effects.includes('invoiceOnline')) {
    await processConfirmedReservation(r.id)
  }

  if (row.effects.includes('tillVoid')) {
    // Option B hybrid (2026-08-12): void OPEN entries (cash still in the drawer);
    // CLOSED (handed-in) entries get a negative counter-entry today, attributed
    // to the refunder — posted periods stay immutable, today's drawer reconciles.
    const closed = await closedEntryIds(r)
    const active = r.tillEntries.filter((e) => e.voidedAt === null)
    const ops = []
    for (const entry of active) {
      if (closed.has(entry.id)) {
        ops.push(prisma.tillEntry.create({
          data: {
            siteId: r.siteId, reservationId: r.id,
            employeeId: opts.employeeId ?? null,
            amount: -entry.amount, settledAt: now,
          },
        }))
      } else {
        ops.push(prisma.tillEntry.update({ where: { id: entry.id }, data: { voidedAt: now } }))
      }
    }
    if (ops.length > 0) await prisma.$transaction(ops)
  }
  if (row.effects.includes('tillRecord')) {
    const amount = opts.amount ?? r.paymentAmount ?? 0
    if (amount > 0 && r.site.type === 'paid') {
      await recordSettlement({
        siteId: r.siteId,
        reservationId: r.id,
        employeeId: opts.employeeId ?? r.employeeId,
        amount,
        settledAt: now,
      })
    }
  }

  // Post-state write: occupancy via day-row (atomic with parent mirror + status),
  // or a bare status write when only the pay axis moves.
  const newStatus =
    row.post.pay !== undefined || row.post.kind !== undefined
      ? storageForState(row.post.kind ?? state.kind, row.post.pay ?? state.pay)
      : undefined

  if (row.post.occ !== undefined) {
    const op = opForOcc(row.post.kind ?? state.kind, row.post.occ)
    await dayRowTransition(r, op, stampsFor(row.post.occ, now), newStatus)
  } else if (newStatus !== undefined || row.effects.includes('clearPaymentRef')) {
    const data = {
      ...(newStatus !== undefined ? { status: newStatus } : {}),
      // The fee snapshot belongs to the attempt: it goes when its ref goes (track 035).
      ...(row.effects.includes('clearPaymentRef') ? { paymentRef: null, guestServiceFee: null } : {}),
      // Settled in cash: the card collect is no longer pending, so there is nothing to roll back.
      ...(event === 'staff.settle' && r.collectRollback ? { collectRollback: Prisma.DbNull } : {}),
    }
    if (event === 'pay.fail') {
      // Track 036 G19: compare-and-set on the status and ref this decision was made from, so a
      // concurrent confirmation (processing -> complete) is never overwritten by a failure.
      const written = await prisma.reservation.updateMany({
        where: { id: r.id, status: r.status, paymentRef: r.paymentRef },
        data,
      })
      if (written.count === 0) return { outcome: 'rejected', state, event, reason: 'concurrent change' }
    } else {
      await prisma.reservation.update({ where: { id: r.id }, data })
    }
  }

  if (row.effects.includes('creditNoteIssue')) {
    const refunded = r.tillEntries.filter((e) => e.voidedAt === null).reduce((s, e) => s + e.amount, 0)
    await issueCreditNote(r.id, refunded)
  }
  if (row.effects.includes('receiptIssue')) {
    await issueReceipt(r.id)
  }
  // The payment this failure was about is over: close its attempt (frees the claim for a retry).
  if (event === 'pay.fail' && r.paymentRef) await closeAttemptByRef(r.paymentRef, ATTEMPT_FAILED)

  return { outcome: 'applied', transition: row, state }
}
