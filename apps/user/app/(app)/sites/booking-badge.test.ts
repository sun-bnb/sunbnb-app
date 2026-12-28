import { describe, it, expect } from 'vitest'
import { bookingCountBadge, qualifyingBookingsWhere, BOOKING_BADGE_MIN } from './booking-badge'

describe('bookingCountBadge', () => {
  it('shows nothing below the threshold, and for junk input', () => {
    expect(BOOKING_BADGE_MIN).toBe(25)
    for (const n of [0, 1, 24, 24.9, -5, NaN, Infinity, -Infinity]) expect(bookingCountBadge(n)).toBeNull()
  })

  it('rounds DOWN to the published step, never up', () => {
    const cases: [number, number][] = [
      [25, 25], [49, 25], [50, 50], [99, 50], [100, 100], [249, 100], [250, 250], [499, 250],
      [500, 500], [999, 500], [1000, 1000], [2499, 1000], [2500, 2500], [4999, 2500],
      [5000, 5000], [9999, 5000], [10000, 10000], [24999, 10000], [25000, 25000],
      [99999, 50000], [100000, 100000], [1_000_000, 1_000_000],
    ]
    for (const [n, step] of cases) expect(bookingCountBadge(n), `n=${n}`).toBe(step)
  })

  it('never exceeds the real count', () => {
    for (let n = 25; n < 30000; n += 7) expect(bookingCountBadge(n)!).toBeLessThanOrEqual(n)
  })
})

describe('qualifyingBookingsWhere', () => {
  const w = qualifyingBookingsWhere('site-1')
  it('counts only complete, standing, guest-made, real-provider sunbed bookings for the site', () => {
    expect(w.siteId).toBe('site-1')
    expect(w.status).toBe('complete') // not pending / processing / payment_failed / canceled / refunded / held / paid-in-cash
    expect(w.type).toBe('days')
    expect(w.isComp).toBe(false)
    expect(w.refundedAt).toBeNull()
    expect(w.employeeId).toBeNull()
    expect(w.splitFromId).toBeNull()
    expect(w.paymentAmount).toEqual({ gt: 0 })
  })
  it('requires a payment ref and excludes demo (pi_demo_) payments', () => {
    expect(w.AND).toEqual([
      { paymentRef: { not: null } },
      { NOT: { paymentRef: { startsWith: 'pi_demo_' } } },
    ])
  })
})
