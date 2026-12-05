/**
 * Full, idempotent refund of a provider payment from a partner flow that is NOT a reservation
 * (table deposits, rejected / discarded F&B orders) — track 036 M8 (gaps G9, G10).
 *
 * Wraps the provider-neutral `issueReservationRefund` (`@repo/data/refund`: dispatches on the ref
 * prefix — Mollie, Stripe Connect, Viva online, demo no-op — and on success reverses the
 * commission cap and settles the guest fee: credit note, Mollie venue credit; a payable without a
 * fee snapshot, e.g. a deposit, makes that settlement a no-op). Every refund is FULL.
 *
 * Idempotency: a provider that refuses because the payment is ALREADY refunded (a replay, a double
 * click, a refund made in the provider's own dashboard) is success, not an error — confirmed by
 * asking the provider for the payment's state, never by sniffing the error text. The guest-fee
 * settlement is re-run in that case (`settleRefundedByRef`, idempotent) so a refund whose
 * settlement was lost still ends credited.
 *
 * NOT a server action (no auth): callers have already verified ownership of the payable.
 */
import { issueReservationRefund } from '@repo/data/refund'
import { fetchProviderPayment } from '@repo/data/payment-provider-state'
import { settleRefundedByRef } from '@repo/data/payment-confirm'

export type FullRefundResult =
  | { status: 'ok'; alreadyRefunded: boolean }
  | { status: 'error'; error: string; needsReconnect?: boolean }

export async function refundPaymentFull(
  paymentRef: string,
  partnerAccountId: string | null | undefined,
  ctx?: { reservationId?: string },
): Promise<FullRefundResult> {
  const outcome = await issueReservationRefund(paymentRef, partnerAccountId, ctx)
  if (outcome.status === 'ok') return { status: 'ok', alreadyRefunded: false }

  let refundedAtProvider = false
  try {
    refundedAtProvider = (await fetchProviderPayment(paymentRef, partnerAccountId)).state === 'refunded'
  } catch {
    // Provider unreachable: the original error stands.
  }
  if (refundedAtProvider) {
    await settleRefundedByRef(paymentRef).catch((err) => console.error('[refund] fee settlement failed', paymentRef, err))
    return { status: 'ok', alreadyRefunded: true }
  }
  return { status: 'error', error: outcome.error, needsReconnect: outcome.reason === 'permission' }
}
