/**
 * Re-verify + finalize a walk-in card collection (NOT a server action: no session / token auth).
 *
 * The ONE code path behind both the staff poll (`getCollectStatus`, token-gated, in
 * `app/sites/[id]/manage/actions.ts`) and the card-present recovery sweep
 * (`/api/cron/collect-reconcile`, track 036 M6), so the two can never disagree:
 *
 *   - provider says paid     → `reverifyAndFinalizeReservation` confirms (idempotent invoices) → `complete`
 *   - provider says failed   → the machine's `pay.fail` row reverts the walk-in to unsettled cash,
 *                              bound to the ref we verified (`{ ref }`): a late outcome of an OLD
 *                              attempt cannot wipe a NEW one → `reverted`
 *     (a MARKED card walk-in is rolled back instead -> `rolled-back`, founder 2026-12-17)
 *   - provider undecided     → nothing is written → `pending` (never revert or complete on an
 *                              unknown outcome)
 *   - the machine refused    → `changed` (stale ref / concurrent change / no longer collecting):
 *                              someone else moved the row first; the caller re-reads, not an error.
 */
import { reverifyAndFinalizeReservation } from '@repo/data/reservation-payment'
import { applyTransition } from '@repo/data/reservation-machine-apply'

/** `rolled-back`: a MARKED card walk-in was undone (seat free / hold restored; the row may be gone). */
export type CollectSettleOutcome = 'complete' | 'reverted' | 'rolled-back' | 'pending' | 'changed'

export async function reverifyCollectingReservation(
  reservationId: string,
  ref: string,
): Promise<CollectSettleOutcome> {
  const fin = await reverifyAndFinalizeReservation(reservationId)
  if (fin.settled === 'complete') return 'complete'
  if (fin.settled === 'failed') {
    // Machine pay.fail: collecting → unsettled cash, paymentRef cleared.
    const result = await applyTransition(reservationId, 'pay.fail', { ref })
    if (result.outcome !== 'applied') return 'changed'
    return result.data?.paymentStatus === 'rolled-back' ? 'rolled-back' : 'reverted'
  }
  return 'pending'
}
