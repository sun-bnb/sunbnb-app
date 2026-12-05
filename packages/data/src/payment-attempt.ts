/**
 * `PaymentAttempt` ledger + atomic checkout claim (track 036, M1 / M3).
 *
 * Every provider payment we START gets a row. The `paymentRef` PREFIX stays the provider
 * discriminator and a payable's `paymentRef` stays the pointer to its CURRENT attempt; this
 * table additionally remembers superseded / failed attempts (a late event for an old ref can be
 * matched to something) and, through `activeKey`, makes "one payment in flight per payable" an
 * atomic DB fact instead of a read-then-write race.
 *
 * THE CLAIM. `activeKey = ${kind}:${entityId}` is a nullable `@unique` column: set while the
 * attempt is `creating`/`open`, NULL once it is closed. Two concurrent creates both INSERT; the
 * unique index lets exactly one win (`.claude/rules/migrations.md`: never a partial index).
 *
 * LIFECYCLE
 *   claimAttempt      → creating   (no ref yet; provider not yet called)
 *   attachRef         → open       (provider answered; ref + checkoutUrl recorded FIRST,
 *                                   then the payable is written — a crash in between still
 *                                   leaves the provider payment findable by ref)
 *   closeAttemptByRef → paid | failed | abandoned | superseded | orphan_refunded
 *   releaseAttempt    → failed     (the provider create threw)
 *
 * A DEAD attempt must never block a legitimate retry, so `claimAttempt` self-heals:
 *   - `creating`, no ref, older than STALE_CLAIM_MS  → the claimer crashed → closed `failed`.
 *   - `open` but the payable no longer points at it (entity gone, a different ref, a failed /
 *     cancelled status, or a null ref past RECORD_GRACE_MS) → closed `superseded`.
 *
 * Rows with NO attempt (payables created before this shipped, demo `pi_demo_*`) are never an
 * error: every lookup here simply answers "none" and callers fall back to today's behaviour.
 * Every function takes an optional `tx`. SERVER-ONLY (imports the Prisma client).
 */

import type { Prisma, PrismaClient, PaymentAttempt } from '@prisma/client'
import prisma from '../index'
import type { PaymentEntityType } from './payment-providers/types'
import {
  ATTEMPT_ACTIVE_STATUSES,
  ATTEMPT_CREATING,
  ATTEMPT_FAILED,
  ATTEMPT_FINAL_STATUSES,
  ATTEMPT_OPEN,
  ATTEMPT_PAID,
  ATTEMPT_SUPERSEDED,
  ORDER_PROCESSING,
  RENTAL_PROCESSING,
  RESERVATION_PROCESSING,
  TAB_PENDING_PAYMENT,
  type AttemptStatus,
} from './reservation-status'

export {
  ATTEMPT_ABANDONED,
  ATTEMPT_CREATING,
  ATTEMPT_FAILED,
  ATTEMPT_OPEN,
  ATTEMPT_ORPHAN_PAID,
  ATTEMPT_ORPHAN_REFUNDED,
  ATTEMPT_PAID,
  ATTEMPT_STATUSES,
  ATTEMPT_SUPERSEDED,
  type AttemptStatus,
} from './reservation-status'

export type { PaymentAttempt }
export type AttemptKind = PaymentEntityType
export type AttemptDb = PrismaClient | Prisma.TransactionClient

/** A `creating` attempt with no ref older than this is a crashed claim (G5): close it and re-claim. */
export const STALE_CLAIM_MS = 2 * 60 * 1000

/**
 * An `open` attempt whose payable still shows a NULL ref is normally the few milliseconds between
 * `attachRef` and the payable write — it only counts as dead (superseded) after this grace.
 */
export const RECORD_GRACE_MS = 15 * 1000

/** How long a losing concurrent claimer waits for the winner's provider answer (same URL back). */
export const BUSY_WAIT_MS = 8 * 1000

// Mirrors TABLE_RESERVATION_STATUS.PENDING_PAYMENT / DEPOSIT_STATUS.PENDING (packages/
// table-reservations-core can't be imported from here without a cycle; same as checkout.ts).
const TABLE_RESERVATION_PENDING_PAYMENT = 'pending_payment'
const DEPOSIT_PENDING = 'pending'

export function activeKeyFor(kind: AttemptKind, entityId: string): string {
  return `${kind}:${entityId}`
}

/** The attempt entity id of a rental group: its lowest booking id (order-independent). */
export function rentalGroupAnchor(bookingIds: string[]): string {
  return [...bookingIds].sort()[0]!
}

/**
 * Best-effort guest email of a payable (the refund / orphan email goes there when the payable is
 * gone). Never throws; null when unknown. Rental groups read the first booking that has one.
 */
export async function resolveGuestEmail(
  kind: AttemptKind,
  entityId: string,
  entityIds?: string[],
  tx?: AttemptDb,
): Promise<string | null> {
  const db = tx ?? prisma
  try {
    switch (kind) {
      case 'reservation': {
        const r = await db.reservation.findUnique({
          where: { id: entityId },
          select: { guestEmail: true, user: { select: { email: true } } },
        })
        return r?.guestEmail ?? r?.user?.email ?? null
      }
      case 'order': {
        const o = await db.order.findUnique({ where: { id: entityId }, select: { user: { select: { email: true } } } })
        return o?.user?.email ?? null
      }
      case 'rental-booking': {
        const rows = await db.rentalBooking.findMany({
          where: { id: { in: entityIds && entityIds.length > 0 ? entityIds : [entityId] } },
          select: { guestEmail: true, user: { select: { email: true } } },
        })
        for (const b of rows) {
          const e = b.guestEmail ?? b.user?.email
          if (e) return e
        }
        return null
      }
      case 'table-deposit': {
        const t = await db.tableReservation.findUnique({ where: { id: entityId }, select: { guestEmail: true } })
        return t?.guestEmail ?? null
      }
      case 'tab': {
        const t = await db.tableTab.findUnique({ where: { id: entityId }, select: { userId: true } })
        if (!t?.userId) return null
        const u = await db.user.findUnique({ where: { id: t.userId }, select: { email: true } })
        return u?.email ?? null
      }
    }
  } catch {
    return null
  }
}

export interface ClaimInput {
  /** `providerFromRef` vocabulary + 'mollie': mollie | stripe | viva | viva-terminal | stripe-terminal. */
  provider: string
  kind: AttemptKind
  /** Rental group: the lowest booking id (`rentalGroupAnchor`). */
  entityId: string
  /** Rental group: every booking id. Default `[entityId]`. */
  entityIds?: string[]
  siteId?: string | null
  restaurantId?: string | null
  /** PartnerAccount.userId — what `dispatchRefund` calls `partnerAccountId`. */
  partnerAccountId?: string | null
  /** What the guest is charged (venue amount + fee). */
  amount: number
  guestServiceFee?: number | null
  guestEmail?: string | null
  /** Staff collecting from a walk-in (QR / card / tap to pay). */
  collect?: boolean
  now?: Date
}

export type ClaimResult =
  | { status: 'claimed'; attempt: PaymentAttempt }
  | { status: 'busy'; attempt: PaymentAttempt }

/** What the payable currently says about its payment (null ref = none recorded). */
interface EntityPaymentState {
  exists: boolean
  /** The ref every row of the payable agrees on; `'__mixed__'` when a rental group disagrees. */
  ref: string | null
  /** The payable is in its "payment started, not yet settled" status. */
  inFlight: boolean
}

async function entityPaymentState(
  db: AttemptDb,
  kind: AttemptKind,
  entityId: string,
  entityIds?: string[],
): Promise<EntityPaymentState> {
  switch (kind) {
    case 'reservation': {
      const r = await db.reservation.findUnique({ where: { id: entityId }, select: { paymentRef: true, status: true } })
      return { exists: !!r, ref: r?.paymentRef ?? null, inFlight: r?.status === RESERVATION_PROCESSING }
    }
    case 'order': {
      const o = await db.order.findUnique({ where: { id: entityId }, select: { paymentRef: true, status: true } })
      return { exists: !!o, ref: o?.paymentRef ?? null, inFlight: o?.status === ORDER_PROCESSING }
    }
    case 'tab': {
      const t = await db.tableTab.findUnique({ where: { id: entityId }, select: { paymentRef: true, status: true } })
      return { exists: !!t, ref: t?.paymentRef ?? null, inFlight: t?.status === TAB_PENDING_PAYMENT }
    }
    case 'table-deposit': {
      const t = await db.tableReservation.findUnique({
        where: { id: entityId },
        select: { paymentRef: true, status: true, depositStatus: true },
      })
      return {
        exists: !!t,
        ref: t?.paymentRef ?? null,
        inFlight: t?.status === TABLE_RESERVATION_PENDING_PAYMENT && t?.depositStatus === DEPOSIT_PENDING,
      }
    }
    case 'rental-booking': {
      const ids = entityIds && entityIds.length > 0 ? entityIds : [entityId]
      const rows = await db.rentalBooking.findMany({
        where: { id: { in: ids } },
        select: { paymentRef: true, status: true },
      })
      if (rows.length === 0) return { exists: false, ref: null, inFlight: false }
      const refs = new Set(rows.map((b) => b.paymentRef))
      const ref = refs.size === 1 ? ([...refs][0] ?? null) : '__mixed__'
      return { exists: true, ref, inFlight: rows.every((b) => b.status === RENTAL_PROCESSING) }
    }
  }
}

/**
 * Does the payable's CURRENT `paymentRef` equal `ref`? (rental: every booking of the group;
 * pass `entityIds`, else just the anchor booking). The payable's pointer stays the authority
 * for "which attempt is live" — an attempt whose ref is not current is stale.
 */
export async function isCurrentRef(
  kind: AttemptKind,
  entityId: string,
  ref: string,
  tx?: AttemptDb,
  entityIds?: string[],
): Promise<boolean> {
  const state = await entityPaymentState(tx ?? prisma, kind, entityId, entityIds)
  return state.exists && state.ref === ref
}

export async function findAttemptByRef(ref: string, tx?: AttemptDb): Promise<PaymentAttempt | null> {
  return (tx ?? prisma).paymentAttempt.findUnique({ where: { ref } })
}

/** The attempt currently holding the claim for a payable (creating / open), if any. */
export async function findActiveAttempt(
  kind: AttemptKind,
  entityId: string,
  tx?: AttemptDb,
): Promise<PaymentAttempt | null> {
  return (tx ?? prisma).paymentAttempt.findUnique({ where: { activeKey: activeKeyFor(kind, entityId) } })
}

/**
 * Is an active attempt still a live one? `null` = alive; otherwise the status to close it with.
 * Pure decision over (attempt, payable state, clock) — exported for the unit tests.
 */
export function deadReason(
  attempt: Pick<PaymentAttempt, 'status' | 'ref' | 'createdAt' | 'updatedAt'>,
  entity: EntityPaymentState | null,
  now: Date,
): AttemptStatus | null {
  if (attempt.status === ATTEMPT_CREATING) {
    const age = now.getTime() - attempt.createdAt.getTime()
    return !attempt.ref && age > STALE_CLAIM_MS ? ATTEMPT_FAILED : null
  }
  if (attempt.status !== ATTEMPT_OPEN || !entity) return null
  if (!entity.exists) return ATTEMPT_SUPERSEDED // payable hard-deleted (cleanup)
  if (entity.ref === null) {
    // Between attachRef and the payable write (ms) — or the payable was reverted for a retry.
    return now.getTime() - attempt.updatedAt.getTime() > RECORD_GRACE_MS ? ATTEMPT_SUPERSEDED : null
  }
  if (entity.ref !== attempt.ref) return ATTEMPT_SUPERSEDED // the payable moved on to another attempt
  if (!entity.inFlight) return ATTEMPT_SUPERSEDED // payment_failed / canceled / refunded / complete
  return null
}

async function closeIfActive(
  db: AttemptDb,
  attemptId: string,
  status: AttemptStatus,
): Promise<boolean> {
  const res = await db.paymentAttempt.updateMany({
    where: { id: attemptId, status: { in: ATTEMPT_ACTIVE_STATUSES } },
    data: { status, activeKey: null },
  })
  return res.count > 0
}

export async function claimAttempt(input: ClaimInput, tx?: AttemptDb): Promise<ClaimResult> {
  const db = tx ?? prisma
  const now = input.now ?? new Date()
  const entityIds = input.entityIds && input.entityIds.length > 0 ? [...input.entityIds].sort() : [input.entityId]
  const activeKey = activeKeyFor(input.kind, input.entityId)
  // Remember who to tell if this payment ever has to be refunded after the payable is gone.
  const guestEmail = input.guestEmail ?? (await resolveGuestEmail(input.kind, input.entityId, entityIds, db))

  for (let round = 0; round < 4; round++) {
    // The active holder for this payable — or, for a rental group, any active attempt that
    // shares a booking with this group (same group asked with a different anchor).
    let existing = await db.paymentAttempt.findUnique({ where: { activeKey } })
    if (!existing && input.kind === 'rental-booking') {
      existing = await db.paymentAttempt.findFirst({
        where: { kind: 'rental-booking', status: { in: ATTEMPT_ACTIVE_STATUSES }, entityIds: { hasSome: entityIds } },
      })
    }

    if (existing) {
      const state =
        existing.status === ATTEMPT_OPEN
          ? await entityPaymentState(db, existing.kind as AttemptKind, existing.entityId, existing.entityIds)
          : null
      const dead = deadReason(existing, state, now)
      if (!dead) return { status: 'busy', attempt: existing }
      await closeIfActive(db, existing.id, dead)
      continue
    }

    // INSERT … ON CONFLICT DO NOTHING (skipDuplicates): the loser gets count 0 instead of a
    // P2002 that would poison an enclosing transaction. The id is minted here to read the row back.
    const id = `pa_${crypto.randomUUID().replace(/-/g, '')}`
    const created = await db.paymentAttempt.createMany({
      data: [
        {
          id,
          provider: input.provider,
          kind: input.kind,
          entityId: input.entityId,
          entityIds,
          siteId: input.siteId ?? null,
          restaurantId: input.restaurantId ?? null,
          partnerAccountId: input.partnerAccountId ?? null,
          amount: input.amount,
          guestServiceFee: input.guestServiceFee ?? null,
          guestEmail,
          collect: input.collect ?? false,
          status: ATTEMPT_CREATING,
          activeKey,
        },
      ],
      skipDuplicates: true,
    })
    if (created.count === 1) {
      const attempt = await db.paymentAttempt.findUniqueOrThrow({ where: { id } })
      return { status: 'claimed', attempt }
    }
    // Lost the INSERT race: loop, the winner is now visible as `existing`.
  }

  const holder = await db.paymentAttempt.findUnique({ where: { activeKey } })
  if (holder) return { status: 'busy', attempt: holder }
  throw new Error(`claimAttempt: could not claim ${activeKey} (claim kept flapping)`)
}

/**
 * The provider answered: record its ref (+ checkout URL) and open the attempt. Do this BEFORE
 * writing the ref onto the payable so a crash in between leaves the payment findable by ref.
 * If the claim was lost meanwhile (taken over as stale) the ref is still recorded — the money
 * trail matters more than the status — but the attempt stays closed.
 */
export async function attachRef(
  attemptId: string,
  ref: string,
  opts: { checkoutUrl?: string | null } = {},
  tx?: AttemptDb,
): Promise<PaymentAttempt> {
  const db = tx ?? prisma
  const claimed = await db.paymentAttempt.updateMany({
    where: { id: attemptId, status: ATTEMPT_CREATING },
    data: { ref, status: ATTEMPT_OPEN, ...(opts.checkoutUrl !== undefined ? { checkoutUrl: opts.checkoutUrl } : {}) },
  })
  if (claimed.count === 0) {
    await db.paymentAttempt.update({
      where: { id: attemptId },
      data: { ref, ...(opts.checkoutUrl !== undefined ? { checkoutUrl: opts.checkoutUrl } : {}) },
    })
  }
  return db.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })
}

/** The provider create failed (or never happened): close the attempt and free the claim. */
export async function releaseAttempt(
  attemptId: string,
  status: AttemptStatus = ATTEMPT_FAILED,
  tx?: AttemptDb,
): Promise<void> {
  await closeIfActive(tx ?? prisma, attemptId, status)
}

/**
 * Close the attempt that owns `ref`. Idempotent; sets `status`, NULLs `activeKey`; never
 * downgrades `paid` / `orphan_refunded`. A closed attempt keeps its reason (a `superseded` one is
 * not rewritten to `failed` by a late event) — only a FINAL outcome (`paid`, `orphan_refunded`)
 * may overwrite a closed non-final status, because money moving is the truth. Returns whether a
 * row was changed.
 */
export async function closeAttemptByRef(
  ref: string,
  status: AttemptStatus,
  tx?: AttemptDb,
): Promise<boolean> {
  const isFinal = ATTEMPT_FINAL_STATUSES.includes(status)
  const res = await (tx ?? prisma).paymentAttempt.updateMany({
    where: { ref, status: isFinal ? { notIn: ATTEMPT_FINAL_STATUSES } : { in: ATTEMPT_ACTIVE_STATUSES } },
    data: { status, activeKey: null },
  })
  return res.count > 0
}

/** Provider says paid and the payable is confirmed: the attempt is `paid`. Safe for any ref (no row = no-op). */
export function markAttemptPaid(ref: string, tx?: AttemptDb): Promise<boolean> {
  return closeAttemptByRef(ref, ATTEMPT_PAID, tx)
}

/** Close whichever attempt currently holds the claim for a payable (revert / failure writers). */
export async function closeActiveAttempt(
  kind: AttemptKind,
  entityId: string,
  status: AttemptStatus = ATTEMPT_FAILED,
  tx?: AttemptDb,
): Promise<void> {
  await (tx ?? prisma).paymentAttempt.updateMany({
    where: { activeKey: activeKeyFor(kind, entityId), status: { in: ATTEMPT_ACTIVE_STATUSES } },
    data: { status, activeKey: null },
  })
}

/**
 * A loser of the claim wants the winner's answer: poll until the attempt leaves `creating`
 * (or `timeoutMs` passes) and return its latest row.
 */
export async function waitForAttempt(
  attemptId: string,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
  tx?: AttemptDb,
): Promise<PaymentAttempt | null> {
  const db = tx ?? prisma
  const deadline = Date.now() + (opts.timeoutMs ?? BUSY_WAIT_MS)
  const interval = opts.intervalMs ?? 100
  let attempt = await db.paymentAttempt.findUnique({ where: { id: attemptId } })
  while (attempt && attempt.status === ATTEMPT_CREATING && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, interval))
    attempt = await db.paymentAttempt.findUnique({ where: { id: attemptId } })
  }
  return attempt
}

/**
 * Is this ACTIVE attempt still the live one for its payable (the answer `claimAttempt` acts on)?
 * Used to short-circuit a repeat create into "here is your existing checkout".
 */
export async function isAttemptLive(attempt: PaymentAttempt, now = new Date(), tx?: AttemptDb): Promise<boolean> {
  if (!ATTEMPT_ACTIVE_STATUSES.includes(attempt.status as AttemptStatus)) return false
  const db = tx ?? prisma
  const state =
    attempt.status === ATTEMPT_OPEN
      ? await entityPaymentState(db, attempt.kind as AttemptKind, attempt.entityId, attempt.entityIds)
      : null
  return deadReason(attempt, state, now) === null
}
