/**
 * What a `cancelCollection` answer lets the floor UI claim (pure, unit-tested).
 *
 * The sunbed view may only return to the seat's previous state, with "Payment didn't go through",
 * when the SERVER says the collect was rolled back. Any other answer means the walk-in still
 * exists in some form, and announcing a rollback would be a lie that hides a seat that is still
 * occupied:
 *   rolled-back  the seating was undone (row gone / hold restored)      -> claim the rollback
 *   complete     the money arrived after all                            -> show "paid"
 *   processing   a card / checkout may still resolve                    -> NOT rolled back
 *   cash         still an unsettled walk-in (nothing was undone)        -> NOT rolled back
 *   error / anything else                                               -> NOT rolled back
 */
export type CancelOutcome = 'rolled-back' | 'complete' | 'processing' | 'not-rolled-back'

export function interpretCancel(res: { status?: string; paymentStatus?: string } | null | undefined): CancelOutcome {
  if (!res || res.status !== 'ok') return 'not-rolled-back'
  if (res.paymentStatus === 'rolled-back') return 'rolled-back'
  if (res.paymentStatus === 'complete') return 'complete'
  if (res.paymentStatus === 'processing') return 'processing'
  return 'not-rolled-back'
}

/** A status poll or create answer that the server itself marks as rolled back. */
export function serverSaysRolledBack(res: { status?: string; paymentStatus?: string; rolledBack?: boolean } | null | undefined): boolean {
  return !!res && res.rolledBack === true
}
