import { describe, it, expect } from 'vitest'
import { reservationFunnelInput } from './reservation'

const site = { id: 's1', name: 'Beach' }

describe('reservationFunnelInput', () => {
  it('reports what the guest paid: venue amount + the Sunbnb service fee', () => {
    expect(reservationFunnelInput({ site, paymentAmount: 10, guestServiceFee: 0.49, items: [] })!.value).toBe(10.49)
  })
  it('legacy NULL fee leaves the value unchanged', () => {
    expect(reservationFunnelInput({ site, paymentAmount: 10, guestServiceFee: null, items: [] })!.value).toBe(10)
  })
})
