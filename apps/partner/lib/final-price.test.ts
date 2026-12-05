import { describe, it, expect } from 'vitest'
import { convertFinalPrice, fixedFeeFor } from './final-price'
import { guestFeeFields } from './guest-fee-fields'

describe('convertFinalPrice (final-price input helper)', () => {
  it('stores final - fee (10.00 final with 0.49 fee -> 9.51)', () => {
    expect(convertFinalPrice('10', 0.49)).toEqual({ ok: true, price: '9.51' })
  })
  it('avoids float drift', () => {
    expect(convertFinalPrice('10.1', 0.49)).toEqual({ ok: true, price: '9.61' })
  })
  it('refuses a final price equal to or below the fee', () => {
    expect(convertFinalPrice('0.49', 0.49)).toEqual({ ok: false, error: 'tooLow' })
    expect(convertFinalPrice('0.30', 0.49)).toEqual({ ok: false, error: 'tooLow' })
  })
  it('rejects blank, zero, negative and non-numeric input', () => {
    for (const v of ['', ' ', '0', '-5', 'abc']) {
      expect(convertFinalPrice(v, 0.49)).toEqual({ ok: false, error: 'invalid' })
    }
  })
})

describe('fixedFeeFor', () => {
  it('reads the fixed fee of the service code from resolved site fees', () => {
    const fees = [
      { serviceCode: 'food-and-beverage', chargeType: 'fixed', feeAmount: 1 },
      { serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0.49 },
    ]
    expect(fixedFeeFor(fees, 'sunbed-rental')).toBe(0.49)
  })
  it('is null for a percentage fee, a missing fee or a zero fee', () => {
    expect(fixedFeeFor([{ serviceCode: 'sunbed-rental', chargeType: 'percentage' }], 'sunbed-rental')).toBeNull()
    expect(fixedFeeFor([], 'sunbed-rental')).toBeNull()
    expect(fixedFeeFor(undefined, 'sunbed-rental')).toBeNull()
    expect(fixedFeeFor([{ serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0 }], 'sunbed-rental')).toBeNull()
  })
})

describe('guestFeeFields (staff collect result)', () => {
  it('passes guestTotal + guestServiceFee through', () => {
    expect(guestFeeFields({ amount: 10, guestServiceFee: 0.49, guestTotal: 10.49 })).toEqual({
      guestTotal: 10.49,
      guestServiceFee: 0.49,
    })
  })
  it('is empty for legacy / fee-free results', () => {
    expect(guestFeeFields({ amount: 10 })).toEqual({})
    expect(guestFeeFields({ amount: 10, guestServiceFee: 0, guestTotal: 10 })).toEqual({})
    expect(guestFeeFields({ guestServiceFee: null, guestTotal: null })).toEqual({})
  })
})
