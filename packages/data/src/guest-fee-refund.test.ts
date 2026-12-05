import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ subFind: vi.fn() }))
vi.mock('../index', () => ({ default: { subscription: { findUnique: m.subFind } } }))

import { creditVenueForRefundedGuestFee, settleGuestFeeRefund, type GuestFeePayable } from './guest-fee-refund'

const payable: GuestFeePayable = {
  kind: 'reservation', id: 'res_1', paymentRef: 'tr_abc', guestServiceFee: 0.49,
  partnerAccountId: 'pa_1', invoiceLink: { reservationId: 'res_1' },
}

beforeEach(() => vi.clearAllMocks())

describe('creditVenueForRefundedGuestFee', () => {
  it('credits the venue subscription customer with an idempotency key per payment naming the payable', async () => {
    m.subFind.mockResolvedValue({ stripeCustomerId: 'cus_9' })
    const credit = vi.fn().mockResolvedValue('cbtxn_1')
    const r = await creditVenueForRefundedGuestFee(payable, { credit })
    expect(r).toEqual({ status: 'credited', balanceTransactionId: 'cbtxn_1' })
    expect(credit).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cus_9', amount: 0.49, idempotencyKey: 'guest-fee-refund:tr_abc',
    }))
    expect(credit.mock.calls[0]![0].description).toContain('res_1')
  })

  it('logs and skips (never throws) when the venue has no Stripe customer', async () => {
    m.subFind.mockResolvedValue({ stripeCustomerId: null })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const credit = vi.fn()
    expect(await creditVenueForRefundedGuestFee(payable, { credit })).toEqual({ status: 'skipped', reason: 'no-stripe-customer' })
    expect(credit).not.toHaveBeenCalled()
  })

  it('returns an error result instead of throwing when Stripe fails', async () => {
    m.subFind.mockResolvedValue({ stripeCustomerId: 'cus_9' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await creditVenueForRefundedGuestFee(payable, { credit: vi.fn().mockRejectedValue(new Error('stripe down')) })
    expect(r).toEqual({ status: 'error', error: 'stripe down' })
  })

  it('has nothing to credit for a waived (0) fee', async () => {
    const credit = vi.fn()
    expect(await creditVenueForRefundedGuestFee({ ...payable, guestServiceFee: 0 }, { credit })).toEqual({ status: 'skipped', reason: 'zero-fee' })
    expect(m.subFind).not.toHaveBeenCalled()
  })
})

describe('settleGuestFeeRefund', () => {
  it('a PARTIAL refund never refunds the fee: no lookup, no credit note, no credit', async () => {
    const credit = vi.fn()
    expect(await settleGuestFeeRefund('tr_abc', { full: false }, { credit })).toEqual({ status: 'skipped', reason: 'partial' })
    expect(credit).not.toHaveBeenCalled()
  })
  it('no payment ref (cash) is a no-op', async () => {
    expect(await settleGuestFeeRefund(null, { full: true })).toMatchObject({ status: 'skipped' })
  })
})
