import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockOnState, mockGetTx } = vi.hoisted(() => ({
  mockOnState: vi.fn(),
  mockGetTx: vi.fn(),
}))
vi.mock('@/app/api/_lib/payment-events', () => ({ onPaymentState: mockOnState }))
vi.mock('@repo/data/viva', () => ({ getVivaCheckoutClient: () => ({ getTransaction: mockGetTx }) }))

import { GET, POST } from './route'

const CODE = '1234567890123456'
const post = (body: unknown) =>
  new NextRequest('http://localhost:3002/api/webhooks/viva', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const event = (id: number, orderCode: number | string = Number(CODE)) => ({
  EventTypeId: id,
  EventData: { TransactionId: 'tx-1', OrderCode: orderCode, StatusId: 'F' },
})

beforeEach(() => {
  vi.clearAllMocks()
  mockOnState.mockResolvedValue({ outcome: 'confirmed' })
})
afterEach(() => {
  delete process.env.VIVA_WEBHOOK_VERIFICATION_KEY
})

describe('GET /api/webhooks/viva', () => {
  it('returns the verification key', async () => {
    process.env.VIVA_WEBHOOK_VERIFICATION_KEY = 'k-1'
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ Key: 'k-1' })
  })
  it('503 when unset', async () => {
    expect((await GET()).status).toBe(503)
  })
})

describe('POST /api/webhooks/viva', () => {
  it('acts only after re-fetch, using the re-fetched state', async () => {
    const order: string[] = []
    mockGetTx.mockImplementation(async () => {
      order.push('fetch')
      return { state: 'paid', orderCode: CODE, amountCents: 4000 }
    })
    mockOnState.mockImplementation(async () => {
      order.push('state')
    })
    const res = await POST(post(event(1796)))
    expect(res.status).toBe(200)
    expect(order).toEqual(['fetch', 'state'])
    expect(mockGetTx).toHaveBeenCalledWith('tx-1')
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'paid', { providerAmount: 40 })
  })

  it('body says paid but re-fetch is pending -> no call', async () => {
    mockGetTx.mockResolvedValue({ state: 'pending', orderCode: CODE })
    expect((await POST(post(event(1796)))).status).toBe(200)
    expect(mockOnState).not.toHaveBeenCalled()
  })

  it('re-fetched state wins over the event type (1798 but actually paid -> paid)', async () => {
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: CODE, amountCents: 1000 })
    await POST(post(event(1798)))
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'paid', { providerAmount: 10 })
  })

  it('orderCode mismatch -> no call', async () => {
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: '9999999999999999' })
    await POST(post(event(1796)))
    expect(mockOnState).not.toHaveBeenCalled()
  })

  it('1798 -> failed', async () => {
    mockGetTx.mockResolvedValue({ state: 'failed', orderCode: CODE })
    await POST(post(event(1798)))
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'failed', { providerAmount: null })
  })

  it('1797 -> refunded', async () => {
    mockGetTx.mockResolvedValue({ state: 'refunded', orderCode: CODE })
    await POST(post(event(1797)))
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'refunded', { providerAmount: null })
  })

  it('unknown event type -> 200 without fetching', async () => {
    const res = await POST(post(event(1234)))
    expect(res.status).toBe(200)
    expect(mockGetTx).not.toHaveBeenCalled()
  })

  it('G1: no payable holds the ref (deleted by cleanup) -> STILL handed to the guarded handler (refund), 200', async () => {
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: CODE, amountCents: 2500 })
    mockOnState.mockResolvedValue({ outcome: 'orphan_refunded' })
    expect((await POST(post(event(1796)))).status).toBe(200)
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'paid', { providerAmount: 25 })
  })

  it('an unreadable amount is not checked (null)', async () => {
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: CODE, amountCents: null })
    await POST(post(event(1796)))
    expect(mockOnState).toHaveBeenCalledWith(null, `vso_${CODE}`, 'paid', { providerAmount: null })
  })

  it('a ref nobody knows (unknown_ref) -> 200', async () => {
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: CODE })
    mockOnState.mockResolvedValue({ outcome: 'unknown_ref' })
    expect((await POST(post(event(1796)))).status).toBe(200)
  })

  it('malformed bodies -> 400', async () => {
    expect((await POST(post('not json'))).status).toBe(400)
    expect((await POST(post({}))).status).toBe(400)
    expect((await POST(post({ EventTypeId: 1796, EventData: { TransactionId: 'a/b', OrderCode: 1 } }))).status).toBe(400)
    expect((await POST(post({ EventTypeId: 1796, EventData: { TransactionId: 'ok', OrderCode: 'x' } }))).status).toBe(400)
    expect(mockGetTx).not.toHaveBeenCalled()
  })

  it('handler error -> 500 (Viva retries)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockGetTx.mockResolvedValue({ state: 'paid', orderCode: CODE })
    mockOnState.mockRejectedValue(new Error('db'))
    expect((await POST(post(event(1796)))).status).toBe(500)
  })
})
