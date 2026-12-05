/**
 * Cleanup support: close the provider checkout BEFORE a payable is garbage-collected
 * (track 036 M2 / G1, founder decision: the 15-minute hold stays; cleanup closes the provider
 * checkout where the provider allows, then deletes; nothing is lost because the attempt survives).
 *
 * `abandonCheckout(kind, entityIds)` answers, per payable the cleanup is about to delete:
 *   - `deletable` — every checkout of it is dead, closed by us, or cannot be closed but will be
 *     refunded if it is ever paid (the attempt is kept as `abandoned` WITH its ref, so a late
 *     paid event resolves to the orphan path in `confirmPaidByRef`). Safe to delete.
 *   - `paid`      — the provider says the money arrived. DO NOT delete: call
 *     `confirmPaidByRef(paidRef)` (the payable is still `processing`, so it confirms).
 *   - `unknown`   — the provider could not be asked or a checkout is being created right now. Do
 *     not delete this one in this run; the next sweep retries.
 *
 * Payables with no attempt (pre-ledger, or a checkout that was never started) are `deletable`
 * unless they hold a `paymentRef`, in which case the provider is asked by that ref the same way.
 * Never throws. SERVER-ONLY.
 */
import prisma from '../index'
import type { PaymentEntityType } from './payment-providers/types'
import {
  ATTEMPT_ABANDONED,
  ATTEMPT_CREATING,
  ATTEMPT_FAILED,
  ATTEMPT_OPEN,
  ATTEMPT_ORPHAN_PAID,
  ATTEMPT_ORPHAN_REFUNDED,
  ATTEMPT_PAID,
  STALE_CLAIM_MS,
  closeAttemptByRef,
  findAttemptByRef,
} from './payment-attempt'
import { closeProviderCheckout, fetchProviderPayment } from './payment-provider-state'

export type AbandonVerdict = 'deletable' | 'paid' | 'unknown'

export interface AbandonResult {
  verdict: AbandonVerdict
  /** Set when `verdict === 'paid'`: the ref to hand to `confirmPaidByRef`. */
  paidRef?: string
}

interface HeldRef {
  ref: string
  partnerAccountId: string | null
}

/** The ref a payable currently holds + its partner (for rails that need it). */
async function payableHolding(kind: PaymentEntityType, id: string): Promise<HeldRef | null> {
  switch (kind) {
    case 'reservation': {
      const r = await prisma.reservation.findUnique({ where: { id }, select: { paymentRef: true, site: { select: { userId: true } } } })
      return r?.paymentRef ? { ref: r.paymentRef, partnerAccountId: r.site.userId } : null
    }
    case 'order': {
      const o = await prisma.order.findUnique({
        where: { id },
        select: { paymentRef: true, site: { select: { userId: true } }, restaurant: { select: { partnerAccountId: true } } },
      })
      return o?.paymentRef ? { ref: o.paymentRef, partnerAccountId: o.site?.userId ?? o.restaurant?.partnerAccountId ?? null } : null
    }
    case 'tab': {
      const t = await prisma.tableTab.findUnique({ where: { id }, select: { paymentRef: true, restaurant: { select: { partnerAccountId: true } } } })
      return t?.paymentRef ? { ref: t.paymentRef, partnerAccountId: t.restaurant.partnerAccountId } : null
    }
    case 'table-deposit': {
      const d = await prisma.tableReservation.findUnique({ where: { id }, select: { paymentRef: true, restaurant: { select: { partnerAccountId: true } } } })
      return d?.paymentRef ? { ref: d.paymentRef, partnerAccountId: d.restaurant.partnerAccountId } : null
    }
    case 'rental-booking': {
      const b = await prisma.rentalBooking.findUnique({ where: { id }, select: { paymentRef: true, site: { select: { userId: true } } } })
      return b?.paymentRef ? { ref: b.paymentRef, partnerAccountId: b.site.userId } : null
    }
  }
}

async function abandonOne(kind: PaymentEntityType, id: string): Promise<AbandonResult> {
  const now = Date.now()
  const attempts = await prisma.paymentAttempt.findMany({
    where: {
      kind,
      OR: [{ entityId: id }, { entityIds: { has: id } }],
      status: { in: [ATTEMPT_CREATING, ATTEMPT_OPEN] },
    },
  })

  const refs = new Map<string, HeldRef>()
  let unknown = false
  for (const a of attempts) {
    if (!a.ref) {
      // A provider create may be in flight and about to mint a payment: not now. A dead one is closed.
      if (now - a.createdAt.getTime() <= STALE_CLAIM_MS) unknown = true
      else
        await prisma.paymentAttempt
          .updateMany({ where: { id: a.id, status: ATTEMPT_CREATING, ref: null }, data: { status: ATTEMPT_FAILED, activeKey: null } })
          .catch(() => undefined)
      continue
    }
    refs.set(a.ref, { ref: a.ref, partnerAccountId: a.partnerAccountId })
  }

  const held = await payableHolding(kind, id)
  if (held && !refs.has(held.ref)) refs.set(held.ref, held)
  else if (held) refs.set(held.ref, { ref: held.ref, partnerAccountId: refs.get(held.ref)!.partnerAccountId ?? held.partnerAccountId })

  for (const { ref, partnerAccountId } of refs.values()) {
    const attempt = await findAttemptByRef(ref)
    if (attempt?.status === ATTEMPT_PAID) return { verdict: 'paid', paidRef: ref }
    // Money already returned / being returned: nothing left to protect.
    if (attempt && (attempt.status === ATTEMPT_ORPHAN_REFUNDED || attempt.status === ATTEMPT_ORPHAN_PAID)) continue

    let state
    try {
      state = (await fetchProviderPayment(ref, partnerAccountId ?? attempt?.partnerAccountId)).state
    } catch (err) {
      console.error('[abandon] provider state unavailable for', ref, err)
      unknown = true
      continue
    }
    if (state === 'paid' || state === 'refunded') return { verdict: 'paid', paidRef: ref }
    if (state === 'failed') {
      await closeAttemptByRef(ref, ATTEMPT_FAILED).catch(() => undefined)
      continue
    }
    // Still open at the provider: close it if the provider allows.
    const closed = await closeProviderCheckout(ref, partnerAccountId ?? attempt?.partnerAccountId)
    if (closed === 'paid') return { verdict: 'paid', paidRef: ref }
    if (closed === 'error') {
      unknown = true
      continue
    }
    // canceled | unsupported: the attempt is abandoned, ref KEPT (a late payment is refunded).
    await closeAttemptByRef(ref, ATTEMPT_ABANDONED).catch(() => undefined)
  }

  return { verdict: unknown ? 'unknown' : 'deletable' }
}

/** See the module header. The result has one entry per requested id. */
export async function abandonCheckout(
  kind: PaymentEntityType,
  entityIds: string[],
): Promise<Record<string, AbandonResult>> {
  const out: Record<string, AbandonResult> = {}
  for (const id of entityIds) {
    try {
      out[id] = await abandonOne(kind, id)
    } catch (err) {
      console.error('[abandon] failed for', kind, id, err)
      out[id] = { verdict: 'unknown' }
    }
  }
  return out
}

/** Deposit holds (`cleanupStalePendingDeposits`): same contract, `table-deposit` payables. */
export function abandonDepositCheckout(reservationIds: string[]): Promise<Record<string, AbandonResult>> {
  return abandonCheckout('table-deposit', reservationIds)
}
