import { describe, expect, it } from 'vitest'
import { finalPriceFromVenue, guestTotal, venuePriceFromFinal } from './guest-fee'

describe('guestTotal', () => {
  it('adds the fee on top of the venue total', () => {
    expect(guestTotal(10, 0.49)).toBe(10.49)
  })

  it('adds the fee once per payment, not per item', () => {
    expect(guestTotal(2 * 9.51, 0.49)).toBe(19.51)
  })

  it('charges the venue total when the fee is waived', () => {
    expect(guestTotal(10, 0)).toBe(10)
  })

  it('never lowers the total for a negative fee', () => {
    expect(guestTotal(10, -0.49)).toBe(10)
  })

  it('rounds to cents', () => {
    expect(guestTotal(0.1, 0.2)).toBe(0.3)
  })
})

describe('venuePriceFromFinal', () => {
  it('stores the final price minus the fee', () => {
    expect(venuePriceFromFinal(10, 0.49)).toBe(9.51)
  })

  it('round-trips with finalPriceFromVenue', () => {
    for (const final of [1, 5.5, 10, 12.99, 25, 100]) {
      const venue = venuePriceFromFinal(final, 0.49)!
      expect(finalPriceFromVenue(venue, 0.49)).toBe(final)
    }
  })

  it('refuses a final price that leaves no positive venue price', () => {
    expect(venuePriceFromFinal(0.49, 0.49)).toBeNull()
    expect(venuePriceFromFinal(0.2, 0.49)).toBeNull()
  })

  it('refuses non-finite input', () => {
    expect(venuePriceFromFinal(Number.NaN, 0.49)).toBeNull()
    expect(venuePriceFromFinal(10, Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('returns the final price unchanged when there is no fee', () => {
    expect(venuePriceFromFinal(10, 0)).toBe(10)
  })
})

describe('guestFeeInvoiceModel (D1 working assumption: B2C, platform VAT, no reverse charge)', () => {
  it('splits the VAT-inclusive fee at the platform rate with no recipient company', async () => {
    const { guestFeeInvoiceModel } = await import('./guest-fee')
    const m = guestFeeInvoiceModel(0.49, 21)
    expect(m.totalAmount).toBe(0.49)
    expect(m.totalCharge).toBe(0.4)
    expect(m.totalTax).toBe(0.09)
    expect(m.totalCharge + m.totalTax).toBeCloseTo(0.49, 10)
    expect(m.reverseCharge).toBe(false)
    expect(m.recipientType).toBe('GUEST')
    expect([m.recipientCompanyName, m.recipientVatNumber, m.recipientCompanyAddress]).toEqual([null, null, null])
    expect(m.line).toEqual({
      charge: 0.4, tax: 0.09, amount: 0.49, vatRate: 21,
      productCode: 'sunbnb-service-fee', description: 'Sunbnb service fee',
    })
  })
})
