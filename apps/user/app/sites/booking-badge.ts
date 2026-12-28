import { RESERVATION_COMPLETE } from '@repo/data/reservation-status'
import { REF_PREFIX } from '@repo/data/payment-refs'

/**
 * Booking-count social proof for the standard venue page (track 037 P4). Pure: no I/O, no React.
 *
 * The claim must never be inflated, so it is built from two conservative rules:
 *   1. WHAT counts: `qualifyingBookingsWhere` (below).
 *   2. HOW it is shown: `bookingCountBadge` shows nothing under 25 and rounds DOWN to a step.
 */

/** Below this many qualifying bookings the venue page shows no claim at all. */
export const BOOKING_BADGE_MIN = 25

/** Largest published step <= n: 25, 50, 100, 250, 500, 1 000, 2 500, 5 000, 10 000, 25 000 ... */
export function bookingCountBadge(n: number): number | null {
  if (!Number.isFinite(n) || n < BOOKING_BADGE_MIN) return null
  const whole = Math.floor(n)
  let best = BOOKING_BADGE_MIN
  // Steps are 25, 50, 100 then x10 each decade: m x 10^k for m in {1, 2.5, 5}.
  for (let decade = 10; decade <= whole * 10; decade *= 10) {
    for (const m of [1, 2.5, 5]) {
      const step = m * decade
      if (step >= BOOKING_BADGE_MIN && step <= whole) best = Math.max(best, step)
    }
  }
  return best
}

/**
 * A reservation counts as a booking only if it is a guest's confirmed, paid, still-standing online
 * sunbed booking: `complete` (the terminal success state; excludes pending / processing /
 * payment_failed / canceled / refunded / held / paid-in-cash), a real non-demo provider payment
 * (`paymentRef` set, not `pi_demo_`), not a comp, not refunded, not staff-created
 * (`employeeId`) and not a split-off child (`splitFromId`, which would double-count the party).
 * `type: 'days'` is the sunbed shape (hours mode is equipment).
 */
export function qualifyingBookingsWhere(siteId: string) {
  return {
    siteId,
    status: RESERVATION_COMPLETE,
    type: 'days',
    isComp: false,
    refundedAt: null,
    employeeId: null,
    splitFromId: null,
    paymentAmount: { gt: 0 },
    AND: [
      { paymentRef: { not: null } },
      { NOT: { paymentRef: { startsWith: REF_PREFIX.demo } } },
    ],
  }
}
