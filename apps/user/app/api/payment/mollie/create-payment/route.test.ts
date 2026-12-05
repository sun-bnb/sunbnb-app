/**
 * Tests for POST /api/payment/mollie/create-payment — the claim-lost mapping (track 036 M1):
 * the shared creator answers `reason: 'in_progress'` when another request holds the checkout
 * claim and has not published its answer yet; that is a 409, not the generic 500.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }) }))
vi.mock('@/app/api/_lib/payment-ids', () => ({
  isDemoPayment: (ref: string | null) => ref?.startsWith('pi_demo_') ?? false,
  isValidEntityId: () => true,
}))

import { POST } from './route'
import prisma from '@repo/data/PrismaCient'
import { createReservationMolliePayment } from '@repo/data/reservation-payment'

process.env.APP_URL = 'https://app.sunbnb.app'

const req = () =>
  new NextRequest('http://localhost:3002/api/payment/mollie/create-payment', {
    method: 'POST',
    body: JSON.stringify({ reservationId: 'res-1', redirectUrl: 'https://app.sunbnb.app/payment/complete' }),
    headers: { 'content-type': 'application/json' },
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
    id: 'res-1', userId: 'user-1', anonId: null, siteId: 'site-1', paymentRef: null, status: 'pending',
  } as any)
})

describe('POST /api/payment/mollie/create-payment', () => {
  it('in_progress -> 409 with the creator\'s message', async () => {
    vi.mocked(createReservationMolliePayment).mockResolvedValue({
      status: 'error', error: 'Payment already in progress', reason: 'in_progress',
    } as any)
    const res = await POST(req())
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('Payment already in progress')
  })

  it('a winner\'s checkout is returned as 200 (a double click lands on ONE payment)', async () => {
    vi.mocked(createReservationMolliePayment).mockResolvedValue({
      status: 'ok', checkoutUrl: 'https://mollie/x', paymentId: 'tr_1',
    } as any)
    const res = await POST(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ checkoutUrl: 'https://mollie/x', paymentId: 'tr_1' })
  })
})
