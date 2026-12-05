/**
 * Consumer cancel paths (track 036 M2/M4): before canceling a payable whose checkout may still be
 * open at the provider, close that checkout so a late payment cannot revive the booking.
 *
 * `abandonCheckout` (`@repo/data/payment-abandon`) closes the provider checkout where the provider
 * allows (Mollie DELETE, Stripe expire) and otherwise marks the attempt `abandoned` WITH its ref,
 * so a payment that still lands is refunded in full by `confirmPaidByRef` instead of confirming.
 * When the provider says the money ALREADY arrived, the payable is confirmed first (`paid`), so
 * the caller then runs its normal paid-cancel refund path.
 */
import { abandonCheckout } from '@repo/data/payment-abandon'
import type { PaymentEntityType } from '@repo/data/payment-providers/types'
import { onPaymentState } from './payment-events'

export type OpenCheckoutOutcome =
  /** The payment had already arrived: the payable was confirmed (re-read its status). */
  | 'paid'
  /** Every checkout of the payable is closed / abandoned (or it never had one). */
  | 'closed'
  /** The provider could not be asked: the attempt stays open; a late payment is still refunded, never revived. */
  | 'unknown'

export async function closeOpenCheckout(kind: PaymentEntityType, entityIds: string[]): Promise<OpenCheckoutOutcome> {
  const verdicts = await abandonCheckout(kind, entityIds)
  let unknown = false
  for (const id of entityIds) {
    const v = verdicts[id]
    if (v?.verdict === 'paid' && v.paidRef) {
      await onPaymentState(null, v.paidRef, 'paid')
      return 'paid'
    }
    if (!v || v.verdict === 'unknown') unknown = true
  }
  return unknown ? 'unknown' : 'closed'
}
