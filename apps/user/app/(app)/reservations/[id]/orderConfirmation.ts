import {
  ORDER_COMPLETE,
  ORDER_ACCEPTED,
  ORDER_PREPARING,
  ORDER_READY,
  ORDER_DELIVERED,
  ORDER_COMPLETED,
} from '@repo/data/reservation-status'

const PAID_ORDER_STATUSES: ReadonlySet<string> = new Set([
  ORDER_COMPLETE,
  ORDER_ACCEPTED,
  ORDER_PREPARING,
  ORDER_READY,
  ORDER_DELIVERED,
  ORDER_COMPLETED,
])

/** "Order received" is only true once payment succeeded — never for payment_failed/pending/canceled. */
export function isOrderConfirmed(status: string | null | undefined): boolean {
  return !!status && PAID_ORDER_STATUSES.has(status)
}
