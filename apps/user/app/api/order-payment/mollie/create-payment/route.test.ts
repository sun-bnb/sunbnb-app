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
    paymentAmount: 10,
    createdAt: new Date(),
  } as any)
  vi.mocked(prisma.order.update).mockResolvedValue({} as any)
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
})
