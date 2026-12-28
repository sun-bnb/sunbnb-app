import { test } from '../../fixtures'

/**
 * demo / refund — the FULL refund leg of a demo sunbed booking (consumer cancel).
 *
 * Expected: a signed-in guest cancels their paid booking → status `canceled`, the seat is free
 * again through /api/sites/[id]/availability, and the Sunbnb fee is credited: a NEGATIVE PLATFORM
 * invoice with `recipient_type = 'GUEST'` and `credits_invoice_id` pointing at the fee invoice
 * (the fee is refunded on a full refund — .claude/rules/payments.md).
 *
 * `test.fixme`, for two product gaps found while building this (track 036 P0, 2026-12-05):
 *
 *  1. NOT REACHABLE IN A BROWSER. The server action `cancelReservation`
 *     (apps/user/app/(app)/reservations/[id]/actions.ts:20) has no caller in the user app — no
 *     component imports it (the rental twin `cancelRentalBooking` is wired to "Cancel booking" in
 *     app/reservations/rental/[id]/view.tsx). A guest cannot cancel a paid sunbed booking from
 *     the UI, so there is nothing to click.
 *
 *  2. NO CREDIT NOTE ON THE DEMO RAIL even if it were called. `applyTransition('user.cancel')`
 *     skips the caller's refund handler for demo refs
 *     (packages/data/src/reservation-machine-apply.ts:1079, `!isDemoPayment(r.paymentRef)`), and
 *     the fee's books are settled only inside that handler (`issueRefund` →
 *     `settleGuestFeeRefund`, apps/user/app/api/_lib/payment-provider.ts:239). A canceled demo
 *     booking therefore keeps its GUEST fee invoice with no credit note, although demo payments
 *     otherwise go through the same invoicing path as real ones.
 *
 * Harness side is ready: `signInGuest` (support/auth.ts) gives the signed-in session the action
 * needs; the booking half is the signed-in test in sunbed-web.spec.ts.
 */
test.fixme('signed-in guest cancels a paid demo booking: canceled, seat freed, fee credit note', async () => {
  // 1. signInGuest + book + payDemo (as in sunbed-web.spec.ts) → assertSettled.
  // 2. Cancel from /reservations/<id> (no control exists today — gap 1).
  // 3. Reservation.status = 'canceled'; publicAvailability() shows the seat available again.
  // 4. Invoices of the reservation: the PARTNER invoice, the GUEST PLATFORM invoice (+0.49) and
  //    ONE credit note: issuer PLATFORM, recipient GUEST, total −0.49, credits_invoice_id = the
  //    fee invoice's id (gap 2).
  // 5. Exactly one "Reservation Cancelled" email in the outbox.
})
