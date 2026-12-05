/**
 * POST|GET /api/reconcile
 *
 * Reconciliation endpoint for stuck payments (track 036 M5). Resolves payments that were left
 * awaiting an outcome by checking the actual provider (Mollie / Stripe / Viva / demo) state.
 *
 *   1. ATTEMPT-DRIVEN: stale `creating` / `open` `PaymentAttempt` rows (oldest first, bounded) go
 *      through `reconcileAttempt` -> the guarded `confirmPaidByRef` / `failPaymentByRef` /
 *      `settleRefundedByRef`. This reaches payables that no longer exist (a paid-late payment is
 *      refunded) and frees wedged tab claims.
 *   2. PAYABLE SWEEP (safety net): reservations, orders, rental groups, tabs and deposits stuck
 *      with a ref for >15 min that step 1 did not already handle. A payable WITH an active attempt
 *      is driven through `reconcileAttempt` (gets the provider amount); one WITHOUT (pre-ledger
 *      payables in flight at deploy, demo refs) goes through the legacy status check ->
 *      `onPaymentState`, which reaches the same guarded functions.
 *   3. `retryOrphanRefunds`: refunds of unhonourable payments that the provider refused earlier.
 *
 * Card-present (`viva_`) refs are never swept here: the partner app owns them (its Viva terminal
 * lives in that process). Optional `?siteId=` scopes every step to one site.
 *
 * Triggered by Vercel Cron (GET, every 15 min — see vercel.json) or a manual
 * call. Authorization: `Bearer ${RECONCILIATION_SECRET}` OR `Bearer ${CRON_SECRET}`
 * (Vercel Cron sends CRON_SECRET). 503 only when neither is configured.
 */

import prisma from '@repo/data/PrismaCient'
import {
  RESERVATION_PROCESSING,
  ORDER_PROCESSING,
  RENTAL_PROCESSING,
  TAB_PENDING_PAYMENT,
  ATTEMPT_ACTIVE_STATUSES,
} from '@repo/data/reservation-status'
import { DEPOSIT_STATUS } from '@repo/table-reservations-core'
import { providerFromRef } from '@repo/data/payment-refs'
import {
  listStaleAttempts,
  reconcileAttempt,
  retryOrphanRefunds,
} from '@repo/data/payment-confirm'
import { findAttemptByRef, type PaymentAttempt } from '@repo/data/payment-attempt'
import { NextRequest } from 'next/server'
import {
  getPaymentStatus,
  isPaymentSucceeded,
  isPaymentFailed,
} from '@/app/api/_lib/payment-provider'
import { afterConfirmed, onPaymentState } from '@/app/api/_lib/payment-events'

export const dynamic = 'force-dynamic'

// ─── Configuration ──────────────────────────────────────────────────────────

/** Records older than this are considered stuck. */
const STALE_THRESHOLD_MINUTES = 15

// ─── Route Handler ──────────────────────────────────────────────────────────

function authorize(request: NextRequest): Response | null {
  const { RECONCILIATION_SECRET, CRON_SECRET } = process.env
  if (!RECONCILIATION_SECRET && !CRON_SECRET) {
    console.error('[Reconcile] Neither RECONCILIATION_SECRET nor CRON_SECRET is configured')
    return Response.json({ error: 'Reconciliation not configured' }, { status: 503 })
  }

  const authHeader = request.headers.get('authorization')
  const ok =
    (!!RECONCILIATION_SECRET && authHeader === `Bearer ${RECONCILIATION_SECRET}`) ||
    (!!CRON_SECRET && authHeader === `Bearer ${CRON_SECRET}`)
  if (!ok) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }
  return null
}

/** Card-present refs are confirmed by the partner floor flow, never swept here. */
function isSweepable(ref: string | null | undefined): ref is string {
  return !!ref && providerFromRef(ref) !== 'viva-terminal'
}

/** New sweep kinds skip demo refs (demo confirms synchronously; nothing to poll). */
function isSweepableLive(ref: string | null | undefined): ref is string {
  return isSweepable(ref) && providerFromRef(ref) !== 'demo'
}

type Bucket = { processed: number; failed: number; errors: number }
type Buckets = Record<'reservations' | 'orders' | 'rentals' | 'tabs' | 'deposits', Bucket>

/** Per-sweep bound (oldest first); the next run continues where this one stopped. */
const BATCH = 50
const PAYABLE_BATCH = 100

const BUCKET_OF_KIND: Record<string, keyof Buckets> = {
  reservation: 'reservations',
  order: 'orders',
  'rental-booking': 'rentals',
  tab: 'tabs',
  'table-deposit': 'deposits',
}

/** Count an outcome of the guarded functions in a bucket. */
function count(bucket: Bucket, outcome: string) {
  switch (outcome) {
    case 'confirmed':
    case 'already':
    case 'orphan_refunded':
    case 'orphan_refund_failed':
    case 'orphan_refunding':
    case 'refund_settled':
      bucket.processed++
      break
    case 'failed':
    case 'stale':
    case 'ignored':
    case 'released':
      bucket.failed++
      break
    case 'error':
    case 'unknown_ref':
      bucket.errors++
      break
    // 'pending': still in flight — next sweep
  }
}

/** Drive one attempt from the provider's state and count it in its kind's bucket. */
async function driveAttempt(attempt: PaymentAttempt, results: Buckets) {
  const bucket = results[BUCKET_OF_KIND[attempt.kind] ?? 'orders']
  const { action, result } = await reconcileAttempt(attempt)
  if (action === 'confirmed' && result && 'kind' in result) await afterConfirmed(result as Parameters<typeof afterConfirmed>[0])
  count(bucket, action)
}

/**
 * Resolve one payable's ref. With an active attempt: the attempt-driven path (provider amount
 * included). Without: the legacy status check applied through `onPaymentState`.
 */
async function reconcileRef(
  ref: string,
  bucket: Bucket,
  label: string,
  entityId: string,
  results: Buckets,
  opts: { paidOnly?: boolean } = {},
) {
  try {
    const attempt = await findAttemptByRef(ref)
    if (attempt && ATTEMPT_ACTIVE_STATUSES.includes(attempt.status as never)) {
      await driveAttempt(attempt, results)
      return
    }
    const status = await getPaymentStatus(ref)
    const succeeded = isPaymentSucceeded(status)
    if (!succeeded && !isPaymentFailed(status)) return // still pending — next sweep
    // paidOnly: a pre-ledger rental has no attempt to say whether it was a staff QR collect (a
    // failed collect must revert to paid-in-cash, not payment_failed) — leave its failure to the
    // webhook / poll.
    if (!succeeded && opts.paidOnly) return
    const res = await onPaymentState(null, ref, succeeded ? 'paid' : 'failed')
    if (res.outcome === 'unknown_ref') {
      console.error(`[Reconcile] No entity found for ${label} ${entityId} (ref ${ref})`)
      bucket.errors++
      return
    }
    count(bucket, succeeded ? (res.outcome === 'confirmed' ? 'confirmed' : 'already') : 'failed')
  } catch (error) {
    console.error(`[Reconcile] Error processing ${label} ${entityId}:`, error)
    bucket.errors++
  }
}

export async function POST(request: NextRequest) {
  return reconcile(request)
}

/** Vercel Cron issues GET. */
export async function GET(request: NextRequest) {
  return reconcile(request)
}

/** Entity ids are CUIDs (`c` + 24 or more lowercase alphanumerics). */
const SITE_ID = /^c[a-z0-9]{24,}$/

async function reconcile(request: NextRequest) {
  const denied = authorize(request)
  if (denied) return denied

  // Optional `?siteId=` scope (track 036): sweep ONE site only. Every caller of this route holds
  // a secret, so the scope is always behind it. Vercel Cron sends no parameter (global sweep).
  // Site-keyed kinds (reservations, orders, rentals) filter on their own `siteId`; a dine-in tab
  // on its dual-written `siteId` or its restaurant's site link; a table deposit on its
  // restaurant's site link. A STANDALONE restaurant (no site link) is therefore never reached by
  // a scoped sweep — only by the global one. Attempts scope the same way (`listStaleAttempts`).
  const scopeParam = request.nextUrl.searchParams.get('siteId')
  if (scopeParam !== null && !SITE_ID.test(scopeParam)) {
    return Response.json({ error: 'Invalid siteId' }, { status: 400 })
  }
  const bySite = scopeParam ? { siteId: scopeParam } : {}
  const byTabSite = scopeParam
    ? { OR: [{ siteId: scopeParam }, { restaurant: { siteId: scopeParam } }] }
    : {}
  const byRestaurantSite = scopeParam ? { restaurant: { siteId: scopeParam } } : {}

  const cutoff = new Date(Date.now() - STALE_THRESHOLD_MINUTES * 60 * 1000)
  const results: Buckets = {
    reservations: { processed: 0, failed: 0, errors: 0 },
    orders: { processed: 0, failed: 0, errors: 0 },
    rentals: { processed: 0, failed: 0, errors: 0 },
    tabs: { processed: 0, failed: 0, errors: 0 },
    deposits: { processed: 0, failed: 0, errors: 0 },
  }
  /** Refs already driven in this run (an attempt and its payable are one payment, handled once). */
  const handled = new Set<string>()

  // ── 1. Attempt-driven sweep ───────────────────────────────────────────

  const attempts = await listStaleAttempts({
    olderThanMs: STALE_THRESHOLD_MINUTES * 60 * 1000,
    siteId: scopeParam ?? undefined,
    take: BATCH,
  })
  for (const attempt of attempts) {
    if (attempt.ref) {
      if (providerFromRef(attempt.ref) === 'viva-terminal') continue // partner floor flow owns card-present
      handled.add(attempt.ref)
    }
    try {
      await driveAttempt(attempt, results)
    } catch (error) {
      console.error(`[Reconcile] Error processing attempt ${attempt.id}:`, error)
      results[BUCKET_OF_KIND[attempt.kind] ?? 'orders'].errors++
    }
  }

  // ── 2. Payable sweep (stuck with a ref, not already handled) ──────────

  const stuckReservations = await prisma.reservation.findMany({
    where: {
      ...bySite,
      status: RESERVATION_PROCESSING,
      paymentRef: { not: null },
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: PAYABLE_BATCH,
  })
  for (const reservation of stuckReservations) {
    const ref = reservation.paymentRef
    if (!isSweepable(ref) || handled.has(ref)) continue
    handled.add(ref)
    await reconcileRef(ref, results.reservations, 'reservation', reservation.id, results)
  }

  const stuckOrders = await prisma.order.findMany({
    where: {
      ...bySite,
      status: ORDER_PROCESSING,
      paymentRef: { not: null },
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: PAYABLE_BATCH,
  })
  for (const order of stuckOrders) {
    const ref = order.paymentRef
    if (!isSweepable(ref) || handled.has(ref)) continue
    handled.add(ref)
    await reconcileRef(ref, results.orders, 'order', order.id, results)
  }

  // Rental bookings: one payment per booking group (swept once, not once per booking).
  const stuckRentals = await prisma.rentalBooking.findMany({
    where: {
      ...bySite,
      status: RENTAL_PROCESSING,
      paymentRef: { not: null },
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: PAYABLE_BATCH,
  })
  for (const rental of stuckRentals) {
    const ref = rental.paymentRef
    if (!isSweepableLive(ref) || handled.has(ref)) continue
    handled.add(ref)
    await reconcileRef(ref, results.rentals, 'rental booking', rental.id, results, { paidOnly: true })
  }

  const stuckTabs = await prisma.tableTab.findMany({
    where: {
      ...byTabSite,
      status: TAB_PENDING_PAYMENT,
      paymentRef: { not: null },
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: PAYABLE_BATCH,
  })
  for (const tab of stuckTabs) {
    const ref = tab.paymentRef
    if (!isSweepableLive(ref) || handled.has(ref)) continue
    handled.add(ref)
    await reconcileRef(ref, results.tabs, 'tab', tab.id, results)
  }

  const stuckDeposits = await prisma.tableReservation.findMany({
    where: {
      ...byRestaurantSite,
      depositStatus: DEPOSIT_STATUS.PENDING,
      paymentRef: { not: null },
      updatedAt: { lt: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: PAYABLE_BATCH,
  })
  for (const deposit of stuckDeposits) {
    const ref = deposit.paymentRef
    if (!isSweepableLive(ref) || handled.has(ref)) continue
    handled.add(ref)
    await reconcileRef(ref, results.deposits, 'table deposit', deposit.id, results)
  }

  // ── 3. Refunds the provider refused earlier ───────────────────────────

  let orphanRefunds = { attempted: 0, refunded: 0, failed: 0 }
  try {
    orphanRefunds = await retryOrphanRefunds({ siteId: scopeParam ?? undefined, take: BATCH })
  } catch (error) {
    console.error('[Reconcile] retryOrphanRefunds failed:', error)
  }

  console.log('[Reconcile] Complete:', results, orphanRefunds)

  return Response.json({
    status: 'ok',
    ...(scopeParam ? { siteId: scopeParam } : {}),
    checked: {
      attempts: attempts.length,
      reservations: stuckReservations.length,
      orders: stuckOrders.length,
      rentals: stuckRentals.length,
      tabs: stuckTabs.length,
      deposits: stuckDeposits.length,
    },
    results,
    orphanRefunds,
  })
}
