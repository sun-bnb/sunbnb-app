/**
 * Provider-neutral payment-state handlers (track 028 P1c, track 036 M4/M5).
 *
 * Webhooks, return routes, entity poll routes and reconcile all funnel into `onPaymentState`,
 * which delegates to the GUARDED data-layer functions (`@repo/data/payment-confirm`): a paid event
 * confirms only a payable that currently holds the ref and is awaiting payment (money for anything
 * else is refunded in full), a failure event touches only the payable whose CURRENT ref it
 * carries, and a refund event settles the guest fee. The domain writes live in `@repo/data`;
 * this file keeps only the glue (and the table-deposit confirmation email).
 */

import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import {
  confirmPaidByRef,
  failPaymentByRef,
  findPaymentEntityByRef,
  settleRefundedByRef,
  type ConfirmResult,
  type FailResult,
} from '@repo/data/payment-confirm'
import { ORDER_REFUNDED, RENTAL_REFUNDED } from '@repo/data/reservation-status'
import { confirmationEmailHtml } from '@repo/table-reservations-core'
import { sendEmail } from '@repo/data/email'

export interface PaymentMeta {
  type: 'reservation' | 'order' | 'rental-booking' | 'table-deposit' | 'tab'
  entityId: string
  siteId?: string
  restaurantId?: string
  bookingIds?: string[]
  /**
   * Set by the partner QR walk-in collection flow. A failed/expired collection
   * must NOT mark the entity payment_failed — it reverts to paid-in-cash so the
   * guest keeps the bed (reservation) or the already-handed-over rental is not
   * stranded (rental-booking). Applies to both reservation and rental-booking
   * types.
   */
  collect?: boolean
}

/**
 * Parse metadata from the Mollie payment.
 * We stored it as a JSON string during payment creation.
 */
export function parsePaymentMeta(metadata: unknown): PaymentMeta | null {
  let parsed: PaymentMeta | null = null
  try {
    if (typeof metadata === 'string') {
      parsed = JSON.parse(metadata) as PaymentMeta
    } else if (metadata && typeof metadata === 'object') {
      parsed = metadata as PaymentMeta
    }
  } catch {
    return null
  }
  // An unidentifiable payment cannot be routed to an entity.
  if (!parsed?.type || !parsed?.entityId) return null
  return parsed
}

/** What `onPaymentState` did, by event: paid -> ConfirmResult, failed -> FailResult, refunded -> `{ outcome: 'refund_settled' }`. */
export type PaymentEventResult = ConfirmResult | FailResult | { outcome: 'refund_settled' }

/**
 * Send the table-deposit confirmation email. Call ONLY when this call performed the confirmation
 * (`confirmPaidByRef` outcome `confirmed`), so it goes out exactly once whichever of webhook /
 * poll / reconcile wins. Never throws.
 */
export async function sendDepositConfirmation(reservationId: string): Promise<void> {
  try {
    const tr = await prisma.tableReservation.findUnique({
      where: { id: reservationId },
      select: {
        id: true,
        guestEmail: true,
        guestName: true,
        from: true,
        to: true,
        partySize: true,
        specialRequests: true,
        depositStatus: true,
        restaurant: { select: { name: true, slug: true, tagline: true } },
      },
    })
    if (!tr?.restaurant || !tr.guestEmail) return
    await sendEmail({
      to: tr.guestEmail,
      subject: `Reservation confirmed at ${tr.restaurant.name}`,
      html: confirmationEmailHtml(tr, tr.restaurant, null),
    })
  } catch (err) {
    console.error('[payment-events] table-deposit confirmation email failed', err)
  }
}

/** Post-confirm side effects that `processConfirmed*` do not own (only the deposit email today). */
export async function afterConfirmed(result: ConfirmResult): Promise<void> {
  if (result.outcome === 'confirmed' && result.kind === 'table-deposit' && result.entityId) {
    await sendDepositConfirmation(result.entityId)
  }
}

async function applyRefundedStatus(ref: string): Promise<void> {
  // Only the payable that CURRENTLY holds this ref (a refund of a superseded attempt is not its business).
  const meta = await findPaymentEntityByRef(ref)
  if (!meta) return
  if (meta.type === 'reservation') {
    // Machine pay.refund.webhook (online·complete OR QR-collected walkin → refunded).
    await applyTransition(meta.entityId, 'pay.refund.webhook')
  } else if (meta.type === 'order') {
    await prisma.order.updateMany({ where: { id: meta.entityId }, data: { status: ORDER_REFUNDED } })
  } else if (meta.type === 'rental-booking') {
    await prisma.rentalBooking.updateMany({
      where: { id: { in: meta.bookingIds ?? [meta.entityId] } },
      data: { status: RENTAL_REFUNDED },
    })
  } else if (meta.type === 'tab') {
    // Tab refunds are out of v1 scope — handled by staff-side flows. No status mutation.
    console.warn('[Mollie Webhook] Tab refund received — not handled in v1:', meta.entityId)
  }
}

/**
 * Apply a provider payment state. `meta` (from provider metadata) is informational only: the
 * payable is always resolved from the REF, and may legitimately be null — a paid event for a
 * deleted / unknown payable must still reach `confirmPaidByRef` so the money is refunded (G1).
 *
 * @param opts.providerAmount euros the provider reports, checked against venue + fee (G16).
 */
export async function onPaymentState(
  _meta: PaymentMeta | null,
  paymentRef: string,
  state: 'paid' | 'failed' | 'refunded',
  opts: { providerAmount?: number | null } = {},
): Promise<PaymentEventResult> {
  switch (state) {
    case 'paid': {
      const result = await confirmPaidByRef(paymentRef, { providerAmount: opts.providerAmount })
      await afterConfirmed(result)
      return result
    }
    case 'failed':
      return failPaymentByRef(paymentRef)
    case 'refunded':
      await applyRefundedStatus(paymentRef)
      await settleRefundedByRef(paymentRef)
      return { outcome: 'refund_settled' }
  }
}

/**
 * Which payable currently holds a paymentRef (same scan order as `findPartnerAccountForPayment`:
 * tab, reservation, order, rental, deposit). Delegates to `@repo/data/payment-confirm`.
 */
export async function findPaymentEntity(paymentRef: string): Promise<PaymentMeta | null> {
  return findPaymentEntityByRef(paymentRef)
}
