/**
 * Automatic full refund when staff reject or discard a PAID F&B order (track 036 M8 / G10,
 * founder decision: every refund is full, never partial).
 *
 * Shared by the site-scoped and restaurant-scoped order actions (NOT a server action: the caller
 * has already verified access). The decision is deliberately narrow:
 *
 *   - only the VOIDING statuses (`rejected`, `discarded`) refund; kitchen progress never does;
 *   - only an order that carries a provider ref (online payment, demo included — a no-op at the
 *     provider but the guest-fee credit note is still issued). Cash and off-platform orders
 *     (`offplatform_…`, unknown prefix) have nothing to refund and keep the old behaviour;
 *   - an order that belongs to a dine-in TAB (`tabId`) is paid as part of the tab: there is no
 *     per-order refund path (the tab's single payment would need a partial refund), so it is left
 *     alone.
 *
 * What the refund covers (via `refundPaymentFull` → `issueReservationRefund`): the provider
 * refund of the whole payment (order total + guest fee), the guest-fee credit note (+ Mollie venue
 * balance credit), idempotent. NOT covered: the PARTNER invoice of the order keeps no credit note
 * (the same open gap as a reservation refund), and `reverseCapForRefundedPayment` only knows
 * reservation / rental payables, so the commission cap is not given back for an order.
 */
import { ORDER_DISCARDED, ORDER_REJECTED } from '@repo/data/reservation-status'
import { providerFromRef } from '@repo/data/payment-refs'
import { refundPaymentFull, type FullRefundResult } from '@/lib/refund-payment'

export interface RefundableOrder {
  paymentRef: string | null
  tabId: string | null
  site?: { userId: string } | null
  restaurant?: { partnerAccountId: string } | null
}

/** Does moving this order to `targetStatus` owe the guest a refund? */
export function owesRefundOnVoid(order: RefundableOrder, targetStatus: string): boolean {
  if (targetStatus !== ORDER_REJECTED && targetStatus !== ORDER_DISCARDED) return false
  if (!order.paymentRef || order.tabId) return false
  return providerFromRef(order.paymentRef) !== null
}

/**
 * Refund the order's whole payment. On success the caller writes `ORDER_REFUNDED` as the final
 * status; on error the order is left untouched (money integrity: never void a paid order without
 * returning the money) and the caller shows the error so the staff can retry.
 */
export async function refundPaidOrder(order: RefundableOrder): Promise<FullRefundResult> {
  const partnerAccountId = order.site?.userId ?? order.restaurant?.partnerAccountId
  return refundPaymentFull(order.paymentRef!, partnerAccountId)
}
