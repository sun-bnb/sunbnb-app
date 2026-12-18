/**
 * Roll back a staff card collect that did not succeed (founder decision 2026-12-17), by id and as a
 * sweep. SERVER-ONLY. The marker model lives in `./collect-rollback` (pure); the machine's
 * `collect.rollback` / `pay.fail` / `collect.abandon` rows do the undoing. Nothing here writes
 * reservation state itself - it only drives `applyTransition` and reports what happened.
 *
 * `rollbackCollectWalkIn(id)` is idempotent and safe under replay and under a race with a
 * concurrent confirm: the undo is a compare-and-set on the status / ref it decided from, and a
 * payment the provider reports PAID is confirmed instead (paid wins).
 */
import { Prisma } from '@prisma/client'
import prisma from '../index'
import { applyTransition } from './reservation-machine-apply'
import { isCardPresentRef } from './payment-refs'
import type { RollbackKind } from './collect-rollback'
import { OP_WALKED_IN, RESERVATION_PAID_IN_CASH, RESERVATION_PROCESSING } from './reservation-status'

export type RollbackCollectResult =
  /** The seating was undone: `deleted` (row gone, seat bookable), `merged` (seats back on the parent hold), `restored` (the hold is back). */
  | { status: 'rolled-back'; rollback: RollbackKind }
  /** The provider says it was PAID (or it was already collected): the payment was confirmed / stays confirmed - nothing undone. */
  | { status: 'confirmed' }
  /** Not resolved, nothing written: a card / tap may be mid-capture, or a checkout could not be closed. Retry later (the sweep does). */
  | { status: 'processing' }
  /** No marker (legacy row) or the row has till / invoice / order history: it stays an unsettled walk-in; `staff.settle` / a new collect still work. */
  | { status: 'unsettled' }
  /** The row no longer exists (already rolled back, replay, or deleted by staff). Treat as "rolled back". */
  | { status: 'gone' }
  /** Not a collectable walk-in any more (settled, a hold again after a restore, released ...). Nothing to do. */
  | { status: 'not-collectable'; reason: string }

/** Default window an abort/cancel may poll the provider for when it does not resolve at once (ms). */
const DEFAULT_POLL_MS = 2_000

export async function rollbackCollectWalkIn(
  reservationId: string,
  opts: { now?: Date; abortPollMs?: number; terminalId?: string } = {},
): Promise<RollbackCollectResult> {
  const res = await applyTransition(reservationId, 'collect.rollback', {
    now: opts.now,
    collect: { abortPollMs: opts.abortPollMs ?? DEFAULT_POLL_MS, terminalId: opts.terminalId },
  })
  switch (res.outcome) {
    case 'not_found':
      return { status: 'gone' }
    case 'applied': {
      const d = (res.data ?? {}) as { paymentStatus?: string; rollback?: RollbackKind }
      if (d.paymentStatus === 'rolled-back' && d.rollback) return { status: 'rolled-back', rollback: d.rollback }
      if (d.paymentStatus === 'complete') return { status: 'confirmed' }
      if (d.paymentStatus === 'processing') return { status: 'processing' }
      return { status: 'unsettled' }
    }
    case 'rejected': {
      const { kind, pay } = res.state
      if (pay === 'collected' || (kind === 'online' && pay === 'complete')) return { status: 'confirmed' }
      if (kind === 'walkin' && (pay === 'unsettled' || pay === 'collecting')) return { status: 'unsettled' } // legacy: no marker
      return { status: 'not-collectable', reason: res.reason }
    }
    case 'effect-failed':
      return { status: 'processing' }
    default:
      return { status: 'not-collectable', reason: res.outcome }
  }
}

export interface SweepCollectRollbacksOptions {
  /** Scope to one site (harness seam, like the other sweeps). */
  siteId?: string
  /** Rows per run (oldest first). Default 50. */
  take?: number
  /** (a) a marked, unsettled walk-in whose collect never started is rolled back after this long. Default 3 min. */
  unsettledGraceMs?: number
  /** (b) a marked card-present collect (`viva_` / `stripe_pi_`) is asked of the provider after this long. Default 10 min. */
  cardPresentStaleMs?: number
  /** (b) a marked QR collect (`tr_` / `stripe_cs_` ...) is asked of the provider after this long: past the provider's own session lifetime (Stripe 30 min). Default 35 min. */
  onlineStaleMs?: number
  now?: Date
}

export interface SweepCollectRollbacksResult {
  checked: number
  rolledBack: number
  confirmed: number
  /** Still undecided at the provider / could not be closed: left for the next run. */
  processing: number
  /** No marker effect (history on the row): left as an unsettled walk-in. */
  unsettled: number
  gone: number
  errors: number
}

/**
 * The interruption net: a marked card walk-in must never stay `unsettled` or `collecting` for ever.
 *   (a) marked + unsettled (created, collect never started) older than the grace -> rolled back;
 *   (b) marked + collecting whose payment is stale -> the provider is asked: PAID confirms,
 *       otherwise the checkout is closed and the row rolled back (a card / tap that may still be
 *       mid-capture is left `processing`).
 * Only rows still seated (`walked-in`) with no till entries qualify. Bounded and idempotent.
 */
export async function sweepCollectRollbacks(
  opts: SweepCollectRollbacksOptions = {},
): Promise<SweepCollectRollbacksResult> {
  const now = opts.now ?? new Date()
  const take = opts.take ?? 50
  const grace = opts.unsettledGraceMs ?? 3 * 60_000
  const cardStale = opts.cardPresentStaleMs ?? 10 * 60_000
  const onlineStale = opts.onlineStaleMs ?? 35 * 60_000
  // SQL NULL and a JSON `null` (what an app writes with a bare `null`) both mean "no marker".
  const marked = {
    AND: [
      { NOT: { collectRollback: { equals: Prisma.DbNull } } },
      { NOT: { collectRollback: { equals: Prisma.JsonNull } } },
    ],
  }
  const scope = opts.siteId ? { siteId: opts.siteId } : {}

  const unsettled = await prisma.reservation.findMany({
    where: {
      ...scope, ...marked,
      status: RESERVATION_PAID_IN_CASH,
      operationalStatus: OP_WALKED_IN,
      updatedAt: { lt: new Date(now.getTime() - grace) },
      tillEntries: { none: {} },
    },
    select: { id: true },
    orderBy: { updatedAt: 'asc' },
    take,
  })
  const collecting = await prisma.reservation.findMany({
    where: {
      ...scope, ...marked,
      status: RESERVATION_PROCESSING,
      operationalStatus: OP_WALKED_IN,
      paymentRef: { not: null },
      updatedAt: { lt: new Date(now.getTime() - Math.min(cardStale, onlineStale)) },
    },
    select: { id: true, paymentRef: true, updatedAt: true },
    orderBy: { updatedAt: 'asc' },
    take,
  })
  const dueCollecting = collecting.filter(
    (c) => now.getTime() - c.updatedAt.getTime() >= (isCardPresentRef(c.paymentRef) ? cardStale : onlineStale),
  )

  const out: SweepCollectRollbacksResult = { checked: 0, rolledBack: 0, confirmed: 0, processing: 0, unsettled: 0, gone: 0, errors: 0 }
  for (const { id } of [...unsettled, ...dueCollecting].slice(0, take)) {
    out.checked++
    try {
      const res = await rollbackCollectWalkIn(id, { now, abortPollMs: 0 })
      if (res.status === 'rolled-back') out.rolledBack++
      else if (res.status === 'confirmed') out.confirmed++
      else if (res.status === 'processing') out.processing++
      else if (res.status === 'gone') out.gone++
      else out.unsettled++
    } catch (err) {
      out.errors++
      console.error('[collect-sweep] rollback failed for', id, err)
    }
  }
  return out
}
