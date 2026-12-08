/**
 * The ONE guarded confirm / fail path for a provider payment (track 036 M4 / M5 / M8).
 *
 * Every "the provider says this ref is paid / failed / refunded" event — webhooks, return routes,
 * entity poll routes, reconcile — goes through here instead of calling `processConfirmed*` or
 * flipping a status directly.
 *
 * INVARIANTS (founder decisions, 2026-12-05)
 *   - A payment is CONFIRMED only for a payable that exists, whose CURRENT `paymentRef` is this
 *     ref, that is in the status a paid event expects (reservation / order / every rental booking
 *     `processing`, tab `pending_payment`, deposit `pending` on a `pending_payment` reservation),
 *     and whose amount equals what the provider reports. `processConfirmed*` stay the invoice
 *     writers and compare-and-set the status again inside their transaction (G19).
 *   - Money that arrives for anything else is REFUNDED IN FULL (fee included) and the guest is
 *     emailed. A canceled / failed / deleted / re-let payable is NEVER revived. No invoice is ever
 *     issued for such a payment, so there is no fee invoice to credit.
 *   - Refunds are always full; the refund is claimed through the attempt row (`orphan_paid` + the
 *     `updatedAt` lease), so concurrent paid events produce ONE provider refund and ONE email.
 *
 * Lookup order for a ref: the payable that currently holds it (tab, reservation, order, rental
 * group, table deposit — same scan order as the user app's old `findPaymentEntity`), else the
 * `PaymentAttempt` row. A ref with neither is `unknown_ref` (pre-ledger payable that was deleted).
 *
 * SERVER-ONLY.
 */
import type { PaymentAttempt } from '@prisma/client'
import prisma from '../index'
import { round } from './payment-math'
import { providerFromRef } from './payment-refs'
import type { PaymentEntityType, PaymentMeta } from './payment-providers/types'
import {
  processConfirmedOrder,
  processConfirmedRentalBooking,
  processConfirmedReservation,
  processConfirmedTabPayment,
  calculateTabTotal,
} from './payment'
import {
  ATTEMPT_CREATING,
  ATTEMPT_FAILED,
  ATTEMPT_OPEN,
  ATTEMPT_ORPHAN_PAID,
  ATTEMPT_ORPHAN_REFUNDED,
  ATTEMPT_PAID,
  ATTEMPT_SUPERSEDED,
  STALE_CLAIM_MS,
  closeAttemptByRef,
  findAttemptByRef,
  markAttemptPaid,
  rentalGroupAnchor,
} from './payment-attempt'
import { fetchProviderPayment } from './payment-provider-state'
import { issueReservationRefund } from './refund'
import { creditVenueForRefundedGuestFee, settleGuestFeeRefund } from './guest-fee-refund'
import { sendOrphanRefundEmail } from './reservation-emails'
import { applyTransition } from './reservation-machine-apply'
import { releaseTabClaim } from './checkout'
import {
  ORDER_PAYMENT_FAILED,
  ORDER_PROCESSING,
  RENTAL_PAYMENT_FAILED,
  RENTAL_PROCESSING,
  RESERVATION_PAID_IN_CASH,
  RESERVATION_PROCESSING,
  TAB_OPEN,
  TAB_PAID,
  TAB_PENDING_PAYMENT,
} from './reservation-status'

// Mirrors table-reservations-core TABLE_RESERVATION_STATUS / DEPOSIT_STATUS (core imports this
// package, so it cannot be imported here; same convention as payment-attempt.ts / checkout.ts).
const TR_PENDING_PAYMENT = 'pending_payment'
const TR_CONFIRMED = 'confirmed'
const DEPOSIT_PENDING = 'pending'
const DEPOSIT_HELD = 'held'
const DEPOSIT_SETTLED = ['held', 'charged', 'refunded', 'released']

/**
 * An `orphan_paid` attempt is being refunded by one worker for this long; a second worker backs
 * off (`orphan_refunding`). A FAILED refund releases the lease immediately (updatedAt reset).
 */
export const ORPHAN_REFUND_LEASE_MS = 2 * 60 * 1000

// ─── Types ──────────────────────────────────────────────────────────────────

export type ConfirmOutcome =
  /** This call performed the confirmation (invoices written, email sent by processConfirmed*). */
  | 'confirmed'
  /** The payable was already confirmed with this ref (replay / lost the race to a concurrent confirm). */
  | 'already'
  /** The payment could not be honoured: it was refunded in full (now, or by an earlier call) and the guest emailed. */
  | 'orphan_refunded'
  /** Same, but the provider refused the refund: the attempt stays `orphan_paid` with `refundError`; `retryOrphanRefunds` retries. */
  | 'orphan_refund_failed'
  /** Same, but another worker holds the refund lease right now. Nothing to do. */
  | 'orphan_refunding'
  /** Neither a payable nor an attempt knows this ref. Nothing is possible; logged loudly. */
  | 'unknown_ref'

export interface ConfirmResult {
  outcome: ConfirmOutcome
  kind?: PaymentEntityType
  /** Rental group: the lowest booking id (`rentalGroupAnchor`), with every id in `bookingIds`. */
  entityId?: string
  bookingIds?: string[]
  siteId?: string
  restaurantId?: string
  /** Why a payment was treated as an orphan (diagnostics / logs). */
  reason?: string
}

export type FailOutcome =
  /** The payable was in flight on this ref: it was reverted / failed and the attempt closed. */
  | 'failed'
  /** The ref is not (or no longer) the payable's current one: only its attempt was closed. */
  | 'stale'
  /** Nothing to do (already paid, payable moved on, replay). */
  | 'ignored'
  | 'unknown_ref'

export interface FailResult {
  outcome: FailOutcome
  kind?: PaymentEntityType
  entityId?: string
}

// ─── Lookup ─────────────────────────────────────────────────────────────────

/**
 * Which payable currently holds `paymentRef`, in the historical scan order (tab, reservation,
 * order, rental group, table deposit). Rentals return every booking sharing the ref; `entityId`
 * is the first booking found, `bookingIds` all of them. Null when no payable holds it.
 */
export async function findPaymentEntityByRef(paymentRef: string): Promise<PaymentMeta | null> {
  const tab = await prisma.tableTab.findFirst({
    where: { paymentRef },
    select: { id: true, siteId: true, restaurantId: true },
  })
  if (tab) return { type: 'tab', entityId: tab.id, siteId: tab.siteId ?? undefined, restaurantId: tab.restaurantId }

  const reservation = await prisma.reservation.findFirst({ where: { paymentRef }, select: { id: true, siteId: true } })
  if (reservation) return { type: 'reservation', entityId: reservation.id, siteId: reservation.siteId ?? undefined }

  const order = await prisma.order.findFirst({ where: { paymentRef }, select: { id: true, siteId: true } })
  if (order) return { type: 'order', entityId: order.id, siteId: order.siteId ?? undefined }

  const bookings = await prisma.rentalBooking.findMany({ where: { paymentRef }, select: { id: true, siteId: true } })
  const first = bookings[0]
  if (first) {
    return {
      type: 'rental-booking',
      entityId: first.id,
      siteId: first.siteId ?? undefined,
      bookingIds: bookings.map((b) => b.id),
    }
  }

  const tr = await prisma.tableReservation.findFirst({ where: { paymentRef }, select: { id: true, restaurantId: true } })
  if (tr) return { type: 'table-deposit', entityId: tr.id, restaurantId: tr.restaurantId }

  return null
}

type PayableState = 'in_flight' | 'done' | 'dead'

interface Snapshot {
  state: PayableState
  /** What the guest should have paid: venue amount + the guest-fee snapshot (deposit: the deposit alone). */
  expectedAmount: number | null
  /** `PartnerAccount.userId` (what the refund dispatchers call `partnerAccountId`). */
  partnerAccountId: string | null
  guestEmail: string | null
}

const cents = (n: number) => Math.round(n * 100)

/** Read the payable that holds the ref and classify it for a paid event. */
async function loadSnapshot(meta: PaymentMeta): Promise<Snapshot | null> {
  switch (meta.type) {
    case 'reservation': {
      const r = await prisma.reservation.findUnique({
        where: { id: meta.entityId },
        select: {
          status: true, paymentAmount: true, guestServiceFee: true, guestEmail: true,
          user: { select: { email: true } }, site: { select: { userId: true } },
          invoices: { select: { id: true }, take: 1 },
        },
      })
      if (!r) return null
      return {
        state: r.status === RESERVATION_PROCESSING ? 'in_flight' : r.status === 'complete' || r.invoices.length > 0 ? 'done' : 'dead',
        expectedAmount: round(round(r.paymentAmount ?? 0) + (r.guestServiceFee ?? 0)),
        partnerAccountId: r.site.userId,
        guestEmail: r.guestEmail ?? r.user?.email ?? null,
      }
    }
    case 'order': {
      const o = await prisma.order.findUnique({
        where: { id: meta.entityId },
        select: {
          status: true, paymentAmount: true, guestServiceFee: true,
          user: { select: { email: true } },
          site: { select: { userId: true } }, restaurant: { select: { partnerAccountId: true } },
          invoices: { select: { id: true }, take: 1 },
        },
      })
      if (!o) return null
      return {
        state: o.status === ORDER_PROCESSING ? 'in_flight' : o.status === 'complete' || o.invoices.length > 0 ? 'done' : 'dead',
        expectedAmount: round(round(o.paymentAmount ?? 0) + (o.guestServiceFee ?? 0)),
        partnerAccountId: o.site?.userId ?? o.restaurant?.partnerAccountId ?? null,
        guestEmail: o.user?.email ?? null,
      }
    }
    case 'rental-booking': {
      const ids = meta.bookingIds ?? [meta.entityId]
      const rows = await prisma.rentalBooking.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, status: true, paymentAmount: true, guestServiceFee: true, guestEmail: true,
          user: { select: { email: true } }, site: { select: { userId: true } },
        },
        orderBy: { id: 'asc' },
      })
      if (rows.length === 0) return null
      const total = round(rows.reduce((s, b) => s + (b.paymentAmount ?? 0), 0))
      return {
        state: rows.every((b) => b.status === RENTAL_PROCESSING)
          ? 'in_flight'
          : rows.every((b) => b.status === 'complete')
            ? 'done'
            : 'dead',
        expectedAmount: round(total + (rows[0]!.guestServiceFee ?? 0)),
        partnerAccountId: rows[0]!.site.userId,
        guestEmail: rows.map((b) => b.guestEmail ?? b.user?.email).find(Boolean) ?? null,
      }
    }
    case 'tab': {
      const t = await prisma.tableTab.findUnique({
        where: { id: meta.entityId },
        select: { status: true, guestServiceFee: true, userId: true, restaurant: { select: { partnerAccountId: true } } },
      })
      if (!t) return null
      let expected: number | null = null
      if (t.status === TAB_PENDING_PAYMENT) {
        try {
          expected = round((await calculateTabTotal(meta.entityId)).payableTotal + (t.guestServiceFee ?? 0))
        } catch {
          expected = null
        }
      }
      const user = t.userId ? await prisma.user.findUnique({ where: { id: t.userId }, select: { email: true } }) : null
      return {
        state: t.status === TAB_PENDING_PAYMENT ? 'in_flight' : t.status === TAB_PAID ? 'done' : 'dead',
        expectedAmount: expected,
        partnerAccountId: t.restaurant.partnerAccountId,
        guestEmail: user?.email ?? null,
      }
    }
    case 'table-deposit': {
      const d = await prisma.tableReservation.findUnique({
        where: { id: meta.entityId },
        select: { status: true, depositStatus: true, depositAmount: true, guestEmail: true, restaurant: { select: { partnerAccountId: true } } },
      })
      if (!d) return null
      const inFlight = d.status === TR_PENDING_PAYMENT && d.depositStatus === DEPOSIT_PENDING
      return {
        state: inFlight ? 'in_flight' : d.status === TR_CONFIRMED && DEPOSIT_SETTLED.includes(d.depositStatus ?? '') ? 'done' : 'dead',
        expectedAmount: round(d.depositAmount ?? 0),
        partnerAccountId: d.restaurant.partnerAccountId,
        guestEmail: d.guestEmail,
      }
    }
  }
}

function resultMeta(meta: PaymentMeta | null, attempt: PaymentAttempt | null): Pick<ConfirmResult, 'kind' | 'entityId' | 'bookingIds' | 'siteId' | 'restaurantId'> {
  if (meta) {
    const ids = meta.bookingIds
    return {
      kind: meta.type,
      entityId: ids && ids.length > 0 ? rentalGroupAnchor(ids) : meta.entityId,
      ...(ids ? { bookingIds: ids } : {}),
      ...(meta.siteId ? { siteId: meta.siteId } : {}),
      ...(meta.restaurantId ? { restaurantId: meta.restaurantId } : {}),
    }
  }
  if (attempt) {
    return {
      kind: attempt.kind as PaymentEntityType,
      entityId: attempt.entityId,
      ...(attempt.kind === 'rental-booking' ? { bookingIds: attempt.entityIds } : {}),
      ...(attempt.siteId ? { siteId: attempt.siteId } : {}),
      ...(attempt.restaurantId ? { restaurantId: attempt.restaurantId } : {}),
    }
  }
  return {}
}

// ─── Confirm ────────────────────────────────────────────────────────────────

/** Table deposit: compare-and-set `pending_payment/pending` → `confirmed/held` on THIS ref. The caller sends the confirmation email iff true. */
async function confirmDepositByRef(entityId: string, ref: string): Promise<boolean> {
  const res = await prisma.tableReservation.updateMany({
    where: { id: entityId, paymentRef: ref, status: TR_PENDING_PAYMENT, depositStatus: DEPOSIT_PENDING },
    data: { status: TR_CONFIRMED, depositStatus: DEPOSIT_HELD },
  })
  return res.count > 0
}

async function runProcessConfirmed(meta: PaymentMeta, ref: string): Promise<boolean> {
  switch (meta.type) {
    case 'reservation':
      return processConfirmedReservation(meta.entityId)
    case 'order':
      return processConfirmedOrder(meta.entityId)
    case 'rental-booking':
      return processConfirmedRentalBooking(ref)
    case 'tab':
      return processConfirmedTabPayment(meta.entityId)
    case 'table-deposit':
      return confirmDepositByRef(meta.entityId, ref)
  }
}

/**
 * The guarded confirm. See the module header for the rules.
 *
 * @param opts.providerAmount what the provider says was paid, in EUROS (`fetchProviderPayment().amount`).
 *   Omitted / null = not checked. A value that differs (to the cent) from venue amount + guest fee
 *   (legacy NULL-fee payable: the venue amount; deposit: the deposit) makes the payment
 *   unconfirmable: it is refunded as an orphan (G16).
 */
export async function confirmPaidByRef(
  ref: string,
  opts: { providerAmount?: number | null } = {},
): Promise<ConfirmResult> {
  const attempt = await findAttemptByRef(ref)
  const meta = await findPaymentEntityByRef(ref)
  const idMeta = resultMeta(meta, attempt)

  if (attempt?.status === ATTEMPT_ORPHAN_REFUNDED) return { outcome: 'orphan_refunded', ...idMeta, reason: 'already refunded' }

  if (!meta) {
    if (!attempt) {
      console.error(`[payment-confirm] UNKNOWN REF: provider says ${ref} is paid but no payable or attempt knows it`)
      return { outcome: 'unknown_ref' }
    }
    // No payable holds the ref: it was deleted, or moved on to another attempt.
    if (attempt.status === ATTEMPT_PAID) return { outcome: 'already', ...idMeta }
    return refundOrphan(ref, { attempt, meta: null, snap: null, reason: 'payable no longer holds this payment' })
  }

  const snap = await loadSnapshot(meta)
  if (!snap) {
    if (attempt?.status === ATTEMPT_PAID) return { outcome: 'already', ...idMeta }
    return refundOrphan(ref, { attempt, meta, snap: null, reason: 'payable vanished' })
  }

  if (snap.state === 'done') {
    await markAttemptPaid(ref).catch(() => undefined)
    return { outcome: 'already', ...idMeta }
  }

  if (snap.state === 'dead') {
    // A payable we already confirmed with this ref and that later moved on (checked in, canceled,
    // refunded, kitchen states …) is a replay, not an orphan.
    if (attempt?.status === ATTEMPT_PAID || (await hasInvoices(meta))) return { outcome: 'already', ...idMeta }
    return refundOrphan(ref, { attempt, meta, snap, reason: 'payable is no longer awaiting payment' })
  }

  // in_flight: amount check (G16)
  const reported = opts.providerAmount
  if (reported != null && snap.expectedAmount != null && cents(reported) !== cents(snap.expectedAmount)) {
    console.error(
      `[payment-confirm] AMOUNT MISMATCH for ${ref}: provider ${reported}, expected ${snap.expectedAmount} (${meta.type} ${meta.entityId})`,
    )
    return refundOrphan(ref, {
      attempt, meta, snap,
      reason: `amount mismatch (provider ${reported}, expected ${snap.expectedAmount})`,
    })
  }

  const performed = await runProcessConfirmed(meta, ref)
  if (performed) {
    await markAttemptPaid(ref).catch(() => undefined) // deposit has no processConfirmed; the others did it already
    return { outcome: 'confirmed', ...idMeta }
  }

  // Not performed by us: a concurrent confirm won (fine), or the payable left the flow (refund).
  const after = await loadSnapshot(meta)
  if (after?.state === 'done') {
    await markAttemptPaid(ref).catch(() => undefined)
    return { outcome: 'already', ...idMeta }
  }
  return refundOrphan(ref, { attempt, meta, snap: after ?? snap, reason: 'payable left the payment flow during confirmation' })
}

async function hasInvoices(meta: PaymentMeta): Promise<boolean> {
  switch (meta.type) {
    case 'reservation':
      return (await prisma.invoice.count({ where: { reservationId: meta.entityId } })) > 0
    case 'order':
      return (await prisma.invoice.count({ where: { orderId: meta.entityId } })) > 0
    case 'tab':
      return (await prisma.invoice.count({ where: { tableTabId: meta.entityId } })) > 0
    case 'rental-booking':
      return (await prisma.invoice.count({ where: { paymentRef: { in: (await prisma.rentalBooking.findMany({ where: { id: { in: meta.bookingIds ?? [meta.entityId] } }, select: { paymentRef: true } })).map((b) => b.paymentRef).filter((r): r is string => !!r) } } })) > 0
    case 'table-deposit':
      return false
  }
}

// ─── Orphan refund ──────────────────────────────────────────────────────────

interface OrphanCtx {
  attempt: PaymentAttempt | null
  meta: PaymentMeta | null
  snap: Snapshot | null
  reason: string
}

/** Make sure an attempt row exists to carry the refund lease (a pre-ledger payable has none). */
async function ensureAttempt(ref: string, ctx: OrphanCtx): Promise<PaymentAttempt | null> {
  if (ctx.attempt) return ctx.attempt
  if (!ctx.meta) return null
  const provider = providerFromRef(ref)
  if (!provider) return null
  const idMeta = resultMeta(ctx.meta, null)
  try {
    return await prisma.paymentAttempt.create({
      data: {
        id: `pa_${crypto.randomUUID().replace(/-/g, '')}`,
        provider,
        kind: ctx.meta.type,
        entityId: idMeta.entityId ?? ctx.meta.entityId,
        entityIds: ctx.meta.bookingIds ?? [ctx.meta.entityId],
        siteId: ctx.meta.siteId ?? null,
        restaurantId: ctx.meta.restaurantId ?? null,
        partnerAccountId: ctx.snap?.partnerAccountId ?? null,
        amount: ctx.snap?.expectedAmount ?? 0,
        guestEmail: ctx.snap?.guestEmail ?? null,
        ref,
        // not `orphan_paid` yet: the refund claim below takes it there (a fresh orphan_paid row would look leased)
        status: ATTEMPT_SUPERSEDED,
        activeKey: null,
      },
    })
  } catch {
    return findAttemptByRef(ref) // lost a create race: the winner's row carries the lease
  }
}

/**
 * Refund the payment in full, once. The lease is the attempt row itself: `orphan_paid` with a
 * fresh `updatedAt` means somebody is refunding it right now.
 */
async function refundOrphan(ref: string, ctx: OrphanCtx): Promise<ConfirmResult> {
  const idMeta = resultMeta(ctx.meta, ctx.attempt)
  const attempt = await ensureAttempt(ref, ctx)
  if (!attempt) {
    console.error(`[payment-confirm] cannot refund ${ref}: no attempt row and no payable to describe it (${ctx.reason})`)
    return { outcome: 'unknown_ref', ...idMeta, reason: ctx.reason }
  }

  const now = new Date()
  const claimed = await prisma.paymentAttempt.updateMany({
    where: {
      ref,
      status: { notIn: [ATTEMPT_PAID, ATTEMPT_ORPHAN_REFUNDED] },
      NOT: { status: ATTEMPT_ORPHAN_PAID, updatedAt: { gt: new Date(now.getTime() - ORPHAN_REFUND_LEASE_MS) } },
    },
    data: { status: ATTEMPT_ORPHAN_PAID, activeKey: null, refundError: null },
  })
  if (claimed.count === 0) {
    const cur = await findAttemptByRef(ref)
    if (cur?.status === ATTEMPT_ORPHAN_REFUNDED) return { outcome: 'orphan_refunded', ...idMeta, reason: ctx.reason }
    if (cur?.status === ATTEMPT_PAID) return { outcome: 'already', ...idMeta }
    return { outcome: 'orphan_refunding', ...idMeta, reason: ctx.reason }
  }

  const partnerAccountId = attempt.partnerAccountId ?? ctx.snap?.partnerAccountId ?? null
  console.error(`[payment-confirm] ORPHAN PAYMENT ${ref} (${attempt.kind} ${attempt.entityId}): ${ctx.reason} - refunding in full`)

  let error: string | null = null
  try {
    // "Already refunded" counts as success (a provider-side refund, or a lost response).
    let alreadyRefunded = false
    try {
      alreadyRefunded = (await fetchProviderPayment(ref, partnerAccountId)).state === 'refunded'
    } catch {
      /* unreadable: just try the refund */
    }
    if (!alreadyRefunded) {
      const out = await issueReservationRefund(ref, partnerAccountId, {
        reservationId: attempt.kind === 'reservation' ? attempt.entityId : undefined,
      })
      if (out.status === 'error') error = out.error
    }
  } catch (err) {
    error = err instanceof Error ? err.message : 'refund failed'
  }

  if (error) {
    // Keep it for the sweep; epoch updatedAt releases the lease so the next caller / sweep retries at once.
    await prisma.paymentAttempt.updateMany({
      where: { ref, status: ATTEMPT_ORPHAN_PAID },
      data: { refundError: error.slice(0, 500), updatedAt: new Date(0) },
    })
    console.error(`[payment-confirm] ORPHAN REFUND FAILED for ${ref}: ${error}`)
    return { outcome: 'orphan_refund_failed', ...idMeta, reason: error }
  }

  const done = await prisma.paymentAttempt.updateMany({
    where: { ref, status: ATTEMPT_ORPHAN_PAID },
    data: { status: ATTEMPT_ORPHAN_REFUNDED, refundedAt: new Date(), refundError: null, activeKey: null },
  })

  // Mollie keeps its application fee on a refund: the venue's balance pays the guest the fee, so
  // credit the venue (idempotent per ref). Stripe / Viva reverse it with the refund. The payable
  // may be gone, so this works from the attempt's snapshot rather than from the payable.
  if (providerFromRef(ref) === 'mollie' && (attempt.guestServiceFee ?? 0) > 0 && partnerAccountId) {
    await creditVenueForRefundedGuestFee({
      kind: attempt.kind === 'rental-booking' ? 'rental' : attempt.kind === 'reservation' || attempt.kind === 'order' || attempt.kind === 'tab' ? attempt.kind : 'order',
      id: attempt.entityId,
      paymentRef: ref,
      guestServiceFee: attempt.guestServiceFee!,
      partnerAccountId,
      invoiceLink: {},
    }).catch((e) => console.error('[payment-confirm] venue credit failed', ref, e))
    await prisma.paymentAttempt.updateMany({ where: { ref, feeSettledAt: null }, data: { feeSettledAt: new Date() } })
  }

  // Tell the guest exactly once (only the call that flipped the row to orphan_refunded).
  if (done.count > 0) {
    await sendOrphanRefundEmail(ctx.snap?.guestEmail ?? attempt.guestEmail, attempt.amount || ctx.snap?.expectedAmount || 0)
  }

  // A payable still in flight on this ref (amount mismatch, left the flow mid-confirm) must not
  // sit in `processing` forever: fail it (CAS-guarded; a canceled one stays canceled).
  if (ctx.meta) await failPaymentByRef(ref).catch((e) => console.error('[payment-confirm] post-refund fail', ref, e))

  return { outcome: 'orphan_refunded', ...idMeta, reason: ctx.reason }
}

/**
 * Re-attempt refunds that failed (`orphan_paid` attempts). Oldest first, bounded. A refund still
 * failing stays `orphan_paid` with the new `refundError`.
 */
export async function retryOrphanRefunds(
  opts: { siteId?: string; take?: number; minAgeMs?: number } = {},
): Promise<{ attempted: number; refunded: number; failed: number }> {
  const cutoff = new Date(Date.now() - (opts.minAgeMs ?? ORPHAN_REFUND_LEASE_MS))
  const rows = await prisma.paymentAttempt.findMany({
    where: {
      status: ATTEMPT_ORPHAN_PAID,
      ref: { not: null },
      updatedAt: { lt: cutoff },
      ...(await siteScope(opts.siteId)),
    },
    orderBy: { updatedAt: 'asc' },
    take: opts.take ?? 25,
  })
  let refunded = 0
  let failed = 0
  for (const a of rows) {
    const meta = await findPaymentEntityByRef(a.ref!)
    const snap = meta ? await loadSnapshot(meta) : null
    const res = await refundOrphan(a.ref!, { attempt: a, meta, snap, reason: a.refundError ? `retry (${a.refundError})` : 'retry' })
    if (res.outcome === 'orphan_refunded') refunded++
    else if (res.outcome === 'orphan_refund_failed') failed++
  }
  return { attempted: rows.length, refunded, failed }
}

// ─── Fail ───────────────────────────────────────────────────────────────────

/**
 * The provider says this payment failed / expired / was canceled. Acts on the payable ONLY when
 * `ref` is its CURRENT ref and it is in flight on it (G3); otherwise it just closes that attempt
 * as `failed`. Always closes the attempt, which frees the claim so the guest can retry at once.
 *
 *   reservation  → machine `pay.fail` with `{ ref }` (walk-in collect → unsettled cash, online →
 *                  payment_failed; the ref and fee snapshot are cleared when the ref goes)
 *   order        → `payment_failed`
 *   rental group → `payment_failed`; a staff COLLECT (the attempt's `collect` flag) → `paid-in-cash`
 *                  with ref + fee cleared
 *   tab          → `open` with ref + fee cleared (guard: `pending_payment` AND ref match)
 *   deposit      → the ref is cleared and the hold stays `pending_payment`/`pending`: the guest can
 *                  retry within the hold and `cleanupStalePendingDeposits` still reaps it later
 */
export async function failPaymentByRef(ref: string): Promise<FailResult> {
  const attempt = await findAttemptByRef(ref)
  if (attempt?.status === ATTEMPT_PAID) {
    return { outcome: 'ignored', kind: attempt.kind as PaymentEntityType, entityId: attempt.entityId } // a late failure of a paid payment
  }
  const meta = await findPaymentEntityByRef(ref)
  if (!meta) {
    if (!attempt) return { outcome: 'unknown_ref' }
    await closeAttemptByRef(ref, ATTEMPT_FAILED)
    return { outcome: 'stale', kind: attempt.kind as PaymentEntityType, entityId: attempt.entityId }
  }

  let acted = false
  switch (meta.type) {
    case 'reservation': {
      const res = await applyTransition(meta.entityId, 'pay.fail', { ref })
      acted = res.outcome === 'applied'
      break
    }
    case 'order': {
      const r = await prisma.order.updateMany({
        where: { id: meta.entityId, paymentRef: ref, status: ORDER_PROCESSING },
        data: { status: ORDER_PAYMENT_FAILED },
      })
      acted = r.count > 0
      break
    }
    case 'rental-booking': {
      const collect = attempt?.collect === true
      const r = await prisma.rentalBooking.updateMany({
        where: { paymentRef: ref, status: RENTAL_PROCESSING },
        data: collect
          ? { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null }
          : { status: RENTAL_PAYMENT_FAILED },
      })
      acted = r.count > 0
      break
    }
    case 'tab': {
      const r = await prisma.tableTab.updateMany({
        where: { id: meta.entityId, paymentRef: ref, status: TAB_PENDING_PAYMENT },
        data: { status: TAB_OPEN, paymentRef: null, guestServiceFee: null },
      })
      acted = r.count > 0
      break
    }
    case 'table-deposit': {
      const r = await prisma.tableReservation.updateMany({
        where: { id: meta.entityId, paymentRef: ref, status: TR_PENDING_PAYMENT, depositStatus: DEPOSIT_PENDING },
        data: { paymentRef: null },
      })
      acted = r.count > 0
      break
    }
  }
  await closeAttemptByRef(ref, ATTEMPT_FAILED)
  return { outcome: acted ? 'failed' : 'ignored', kind: meta.type, entityId: meta.entityId }
}

// ─── Provider-initiated refunds (G15) ───────────────────────────────────────

/**
 * The provider reports a refund we did not issue ourselves (dashboard refund, Viva 1797 webhook).
 * Settles the guest fee idempotently (credit note + Mollie venue credit, full refunds only) and
 * stamps the attempt: `refundedAt` and, when the settlement went through, `feeSettledAt`.
 * Never throws.
 */
export async function settleRefundedByRef(ref: string): Promise<{ settled: boolean }> {
  let settled = false
  try {
    const res = await settleGuestFeeRefund(ref, { full: true })
    const noteFailed = res.creditNote?.status === 'error'
    const creditFailed = res.venueCredit?.status === 'error'
    const partnerFailed = res.partnerCreditNotes != null && 'error' in res.partnerCreditNotes
    settled = res.status === 'settled' && !noteFailed && !creditFailed && !partnerFailed
  } catch (err) {
    console.error('[payment-confirm] settleRefundedByRef failed', ref, err)
  }
  try {
    const now = new Date()
    await prisma.paymentAttempt.updateMany({ where: { ref, refundedAt: null }, data: { refundedAt: now } })
    if (settled) await prisma.paymentAttempt.updateMany({ where: { ref, feeSettledAt: null }, data: { feeSettledAt: now } })
  } catch (err) {
    console.error('[payment-confirm] could not stamp the attempt refund markers', ref, err)
  }
  return { settled }
}

// ─── Sweep (M5) ─────────────────────────────────────────────────────────────

async function siteScope(siteId?: string) {
  if (!siteId) return {}
  const restaurants = await prisma.restaurant.findMany({ where: { siteId }, select: { id: true } })
  return { OR: [{ siteId }, ...(restaurants.length > 0 ? [{ restaurantId: { in: restaurants.map((r) => r.id) } }] : [])] }
}

/**
 * Attempts the reconcile sweep should look at: `creating` / `open` ones untouched for
 * `olderThanMs`, oldest first, bounded. `orphan_paid` (failed orphan refunds) are NOT here; they
 * go to `retryOrphanRefunds`.
 */
export async function listStaleAttempts(opts: {
  olderThanMs: number
  siteId?: string
  take: number
}): Promise<PaymentAttempt[]> {
  return prisma.paymentAttempt.findMany({
    where: {
      status: { in: [ATTEMPT_CREATING, ATTEMPT_OPEN] },
      updatedAt: { lt: new Date(Date.now() - opts.olderThanMs) },
      ...(await siteScope(opts.siteId)),
    },
    orderBy: { updatedAt: 'asc' },
    take: opts.take,
  })
}

export type ReconcileAction =
  | 'confirmed' | 'already' | 'orphan_refunded' | 'orphan_refund_failed' | 'orphan_refunding' | 'unknown_ref'
  | 'failed' | 'stale' | 'ignored'
  | 'refund_settled' | 'released' | 'pending' | 'error'

/**
 * Drive ONE stale attempt from the provider's current state: paid → `confirmPaidByRef` (with the
 * provider's amount), failed → `failPaymentByRef`, refunded → `settleRefundedByRef`, pending →
 * nothing, a `creating` attempt with no ref past STALE_CLAIM_MS → released (a wedged tab is
 * reopened). Never throws; a provider error is `error` (try again next sweep).
 */
export async function reconcileAttempt(attempt: PaymentAttempt): Promise<{ action: ReconcileAction; result?: ConfirmResult | FailResult }> {
  try {
    if (attempt.status === ATTEMPT_CREATING && !attempt.ref) {
      if (Date.now() - attempt.createdAt.getTime() <= STALE_CLAIM_MS) return { action: 'pending' }
      await prisma.paymentAttempt.updateMany({
        where: { id: attempt.id, status: ATTEMPT_CREATING, ref: null },
        data: { status: ATTEMPT_FAILED, activeKey: null },
      })
      if (attempt.kind === 'tab') await releaseTabClaim(attempt.entityId)
      return { action: 'released' }
    }
    if (!attempt.ref) return { action: 'pending' }
    const provider = await fetchProviderPayment(attempt.ref, attempt.partnerAccountId)
    switch (provider.state) {
      case 'paid': {
        const result = await confirmPaidByRef(attempt.ref, { providerAmount: provider.amount })
        return { action: result.outcome, result }
      }
      case 'failed': {
        const result = await failPaymentByRef(attempt.ref)
        return { action: result.outcome === 'unknown_ref' ? 'stale' : result.outcome, result }
      }
      case 'refunded':
        await settleRefundedByRef(attempt.ref)
        return { action: 'refund_settled' }
      default:
        return { action: 'pending' }
    }
  } catch (err) {
    console.error('[payment-confirm] reconcileAttempt failed', attempt.id, err)
    return { action: 'error' }
  }
}
