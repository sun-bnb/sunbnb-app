/**
 * Tests for POST /api/order-payment/mollie/create-payment (track 035: guest-paid service fee).
 * The guest is charged guestTotal (venue price + fee) with applicationFee = fee, and the fee
 * snapshot is written together with the ref through markOrderCheckoutStarted.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockGetValidMollieToken, mockPaymentsCreate } = vi.hoisted(() => ({
  mockGetValidMollieToken: vi.fn(),
  mockPaymentsCreate: vi.fn(),
}))

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }) }))
vi.mock('@/app/api/_lib/mollie', () => ({
  getMollieClientForPartner: vi.fn(() => ({
    profiles: { page: vi.fn() },
    payments: { create: mockPaymentsCreate },
  })),
  getValidMollieToken: mockGetValidMollieToken,
}))

import { POST } from './route'
import prisma from '@repo/data/PrismaCient'
import { loadFeeContext } from '@repo/data/payment'
import { guestChargeForOrder, markOrderCheckoutStarted } from '@repo/data/guest-charge'
import { claimAttempt, attachRef, releaseAttempt, waitForAttempt } from '@repo/data/payment-attempt'

const ORDER_ID = 'clxo0000000000000000000000'
const REDIRECT_URL = 'https://app.sunbnb.app/order/complete'
process.env.APP_URL = 'https://app.sunbnb.app'

function makeRequest() {
  return new NextRequest('http://localhost:3002/api/order-payment/mollie/create-payment', {
    method: 'POST',
    body: JSON.stringify({ orderId: ORDER_ID, redirectUrl: REDIRECT_URL }),
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(prisma.order.findUnique).mockResolvedValue({
    id: ORDER_ID,
    siteId: 'site-1',
    userId: 'user-1',
    anonId: null,
    paymentRef: null,
    status: 'pending',
    paymentAmount: 10,
    createdAt: new Date(),
  } as any)
  vi.mocked(prisma.order.update).mockResolvedValue({} as any)
  vi.mocked(claimAttempt).mockResolvedValue({ status: 'claimed', attempt: { id: 'attempt-1' } } as any)
  vi.mocked(loadFeeContext).mockResolvedValue({
    site: { id: 'site-1', serviceFees: [] },
    partnerAccount: {
      userId: 'partner-1',
      mollieAccessToken: 'tok',
      mollieProfileId: 'pfl_1',
      subscription: null,
      serviceFees: [],
    },
    settings: { serviceFees: [] },
  } as any)
  mockGetValidMollieToken.mockResolvedValue('valid')
  vi.mocked(guestChargeForOrder).mockResolvedValue({
    venueAmount: 10, fee: 0.49, guestTotal: 10.49, serviceCode: 'food-and-beverage',
  })
  mockPaymentsCreate.mockResolvedValue({ id: 'tr_order1', getCheckoutUrl: () => 'https://checkout.mollie.com/o' })
})

describe('POST /api/order-payment/mollie/create-payment', () => {
  it('charges the guest total with applicationFee = the service fee, and snapshots the fee with the ref', async () => {
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(guestChargeForOrder).toHaveBeenCalledWith(ORDER_ID)
    expect(mockPaymentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: { value: '10.49', currency: 'EUR' },
        applicationFee: { amount: { value: '0.49', currency: 'EUR' }, description: 'Platform fee' },
      }),
    )
    expect(markOrderCheckoutStarted).toHaveBeenCalledWith(ORDER_ID, 'tr_order1', 0.49)
  })

  it('sends no applicationFee and charges the plain venue amount when the fee is waived', async () => {
    vi.mocked(guestChargeForOrder).mockResolvedValue({
      venueAmount: 10, fee: 0, guestTotal: 10, serviceCode: 'food-and-beverage',
    })
    await POST(makeRequest())
    const arg = mockPaymentsCreate.mock.calls[0]![0]
    expect(arg.amount).toEqual({ value: '10.00', currency: 'EUR' })
    expect(arg).not.toHaveProperty('applicationFee')
    expect(markOrderCheckoutStarted).toHaveBeenCalledWith(ORDER_ID, 'tr_order1', 0)
  })

  it('retries once WITHOUT the applicationFee for our own account, still charging the guest total', async () => {
    mockPaymentsCreate
      .mockRejectedValueOnce(Object.assign(new Error('Application fees can not be created for your own account'), { statusCode: 422 }))
      .mockResolvedValueOnce({ id: 'tr_retry', getCheckoutUrl: () => 'https://checkout.mollie.com/r' })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockPaymentsCreate.mock.calls[1]![0]).not.toHaveProperty('applicationFee')
    expect(mockPaymentsCreate.mock.calls[1]![0].amount.value).toBe('10.49')
  })

  it('claims the attempt BEFORE the provider create and gives the attempt the ref BEFORE the order', async () => {
    await POST(makeRequest())
    expect(claimAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'mollie', kind: 'order', entityId: ORDER_ID, amount: 10.49, guestServiceFee: 0.49 }),
    )
    expect(attachRef).toHaveBeenCalledWith('attempt-1', 'tr_order1', { checkoutUrl: 'https://checkout.mollie.com/o' })
    const order = (fn: unknown) => vi.mocked(fn as never).mock.invocationCallOrder[0]!
    expect(order(claimAttempt)).toBeLessThan(mockPaymentsCreate.mock.invocationCallOrder[0]!)
    expect(mockPaymentsCreate.mock.invocationCallOrder[0]!).toBeLessThan(order(attachRef))
    expect(order(attachRef)).toBeLessThan(order(markOrderCheckoutStarted))
  })

  it('double click: the loser gets the winner\'s checkout and no second Mollie payment is minted', async () => {
    vi.mocked(claimAttempt).mockResolvedValue({
      status: 'busy',
      attempt: { id: 'a0', status: 'open', ref: 'tr_winner', checkoutUrl: 'https://checkout.mollie.com/w' },
    } as any)
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ checkoutUrl: 'https://checkout.mollie.com/w', paymentId: 'tr_winner' })
    expect(mockPaymentsCreate).not.toHaveBeenCalled()
    expect(markOrderCheckoutStarted).not.toHaveBeenCalled()
  })

  it('the winner is still creating -> 409 in_progress', async () => {
    vi.mocked(claimAttempt).mockResolvedValue({ status: 'busy', attempt: { id: 'a0', status: 'creating', ref: null } } as any)
    vi.mocked(waitForAttempt).mockResolvedValue({ id: 'a0', status: 'creating', ref: null } as any)
    const res = await POST(makeRequest())
    expect(res.status).toBe(409)
    expect(mockPaymentsCreate).not.toHaveBeenCalled()
  })

  it('a provider failure closes the attempt and fails the order', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockPaymentsCreate.mockRejectedValue({ statusCode: 500, message: 'down' })
    const res = await POST(makeRequest())
    expect(res.status).toBe(500)
    expect(releaseAttempt).toHaveBeenCalledWith('attempt-1')
    expect(prisma.order.update).toHaveBeenCalledWith({ where: { id: ORDER_ID }, data: { status: 'payment_failed' } })
  })

  it.each(['payment_failed', 'processing', 'canceled', 'complete'])(
    'refuses an order that is not pending (status %s) before any claim or provider call',
    async (status) => {
      vi.mocked(prisma.order.findUnique).mockResolvedValue({
        id: ORDER_ID, siteId: 'site-1', userId: 'user-1', anonId: null, paymentRef: null, status, paymentAmount: 10,
      } as any)
      const res = await POST(makeRequest())
      expect(res.status).toBe(400)
      expect(claimAttempt).not.toHaveBeenCalled()
      expect(mockPaymentsCreate).not.toHaveBeenCalled()
    },
  )
})
