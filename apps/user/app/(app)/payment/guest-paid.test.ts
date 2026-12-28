import { describe, it, expect } from 'vitest'
import { guestPaid, rentalGroupPaid } from './guest-paid'

describe('guestPaid', () => {
  it('adds the snapshotted fee to the venue amount', () => {
    expect(guestPaid(10, 0.49)).toEqual({ venue: 10, fee: 0.49, paid: 10.49 })
  })
  it('legacy NULL fee: the guest paid exactly paymentAmount', () => {
    expect(guestPaid(10, null)).toEqual({ venue: 10, fee: 0, paid: 10 })
    expect(guestPaid(10, undefined).paid).toBe(10)
  })
  it('waived fee (0) and cash / unpaid (no amount) add nothing', () => {
    expect(guestPaid(10, 0).paid).toBe(10)
    expect(guestPaid(0, 0.49)).toEqual({ venue: 0, fee: 0, paid: 0 })
    expect(guestPaid(null, 0.49).paid).toBe(0)
  })
})

describe('rentalGroupPaid', () => {
  it('sums the group and adds the fee from the LOWEST-id booking only', () => {
    const group = [
      { id: 'rb-2', paymentAmount: 5, guestServiceFee: null },
      { id: 'rb-1', paymentAmount: 7.5, guestServiceFee: 0.49 },
    ]
    expect(rentalGroupPaid(group)).toEqual({ venue: 12.5, fee: 0.49, paid: 12.99 })
  })
  it('ignores a fee on a non-anchor row and a legacy group stays unchanged', () => {
    expect(rentalGroupPaid([{ id: 'a', paymentAmount: 5 }, { id: 'b', paymentAmount: 5, guestServiceFee: 0.49 }]).paid).toBe(10)
  })
  it('falls back to totalPrice when paymentAmount is missing', () => {
    expect(rentalGroupPaid([{ id: 'a', totalPrice: 20, guestServiceFee: 0.49 }]).paid).toBe(20.49)
  })
})
