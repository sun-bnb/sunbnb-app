import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

const mockMollieGet = vi.fn()
// Token resolution + refresh now funnel through the centralized manager
// (findPartnerAccountForPayment → getValidMollieToken), so mock those rather
// than the raw prisma token lookups the webhook used to do itself.
const { mockFindPartnerAccount, mockGetValidToken, MockReconnectError } = vi.hoisted(() => {
  class MockReconnectError extends Error {
    constructor(message = 'reconnect required') {
      super(message)
      this.name = 'MollieReconnectRequiredError'
    }
  }
  return {
    mockFindPartnerAccount: vi.fn(),
    mockGetValidToken: vi.fn(),
    MockReconnectError,
  }
})
vi.mock('@/app/api/_lib/mollie', () => ({
  getMollieClientForPartner: () => ({
    payments: { get: mockMollieGet },
  }),
  isMolliePayment: (ref: string | null) => ref?.startsWith('tr_') ?? false,
  findPartnerAccountForPayment: mockFindPartnerAccount,
  getValidMollieToken: mockGetValidToken,
  MollieReconnectRequiredError: MockReconnectError,
}))

// vi.hoisted() so these are available in vi.mock() factories (which are hoisted)
const { mockSendEmail, mockConfirmationEmailHtml } = vi.hoisted(() => ({
  mockSendEmail: vi.fn().mockResolvedValue(undefined),
  mockConfirmationEmailHtml: vi.fn().mockReturnValue('<html>confirm</html>'),
}))

// Mock @repo/data/email so sendEmail (called in table-deposit path) is a no-op
vi.mock('@repo/data/email', () => ({
  sendEmail: mockSendEmail,
}))

// Mock @repo/table-reservations-core — only the symbols used by the webhook
vi.mock('@repo/table-reservations-core', () => ({
  confirmationEmailHtml: mockConfirmationEmailHtml,
  DEPOSIT_STATUS: {
    NONE: 'none',
    PENDING: 'pending',
    HELD: 'held',
    CHARGED: 'charged',
    REFUNDED: 'refunded',
    RELEASED: 'released',
  },
}))

import { POST } from './route'
import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import {
  confirmPaidByRef,
  failPaymentByRef,
  settleRefundedByRef,
  findPaymentEntityByRef,
} from '@repo/data/payment-confirm'
import { findAttemptByRef } from '@repo/data/payment-attempt'

const mockConfirm = vi.mocked(confirmPaidByRef)
const mockFail = vi.mocked(failPaymentByRef)
const mockSettleRefunded = vi.mocked(settleRefundedByRef)

function makeWebhookRequest(paymentId?: string) {
  const formBody = paymentId ? `id=${paymentId}` : ''
  return new NextRequest('http://localhost:3002/api/webhooks/mollie', {
    method: 'POST',
    body: formBody,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()

  // Default: a partner resolves and the centralized manager returns a valid token.
  mockFindPartnerAccount.mockResolvedValue('partner-1')
  mockGetValidToken.mockResolvedValue('access_test')
  // Default: no table reservation (overridden in table-deposit tests)
  vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue(null)
  // sendEmail: reset so we can assert call counts
  mockSendEmail.mockResolvedValue(undefined)
  mockConfirm.mockResolvedValue({ outcome: 'confirmed' })
  mockFail.mockResolvedValue({ outcome: 'failed' })
  vi.mocked(findPaymentEntityByRef).mockResolvedValue(null)
  vi.mocked(findAttemptByRef).mockResolvedValue(null)
})

describe('POST /api/webhooks/mollie', () => {
  it('returns 400 when payment id is missing', async () => {
    const req = new NextRequest('http://localhost:3002/api/webhooks/mollie', {
      method: 'POST',
      body: '',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
  })

  it('returns 400 for invalid payment id format', async () => {
    const res = await POST(makeWebhookRequest('invalid_id'))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('format')
  })

  it('returns 400 for SQL injection attempt in payment id', async () => {
    const res = await POST(makeWebhookRequest("tr_'; DROP TABLE--"))
    expect(res.status).toBe(400)
  })

  it('returns 200 when neither a payable nor an attempt names a partner for the payment', async () => {
    mockFindPartnerAccount.mockResolvedValue(null)
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.received).toBe(true)
    expect(mockMollieGet).not.toHaveBeenCalled()
  })

  it('G1: a DELETED payable still resolves its partner through the attempt, and the paid event is refunded', async () => {
    mockFindPartnerAccount.mockResolvedValue(null) // payable gone (cleanup)
    vi.mocked(findAttemptByRef).mockResolvedValue({ ref: 'tr_abc123', partnerAccountId: 'partner-from-attempt' } as any)
    mockMollieGet.mockResolvedValue({ status: 'paid', amount: { value: '12.50', currency: 'EUR' }, metadata: null })
    mockConfirm.mockResolvedValue({ outcome: 'orphan_refunded' })

    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    expect(mockGetValidToken).toHaveBeenCalledWith('partner-from-attempt')
    expect(mockConfirm).toHaveBeenCalledWith('tr_abc123', { providerAmount: 12.5 })
  })

  it('returns 200 without fetching the payment when the partner must reconnect', async () => {
    mockGetValidToken.mockRejectedValue(new MockReconnectError())
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.received).toBe(true)
    expect(mockMollieGet).not.toHaveBeenCalled()
  })

  it('returns 500 on a transient token-refresh failure (triggers retry)', async () => {
    mockGetValidToken.mockRejectedValue(new Error('network blip'))
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(500)
    expect(mockMollieGet).not.toHaveBeenCalled()
  })

  it.each([
    ['reservation', { type: 'reservation', entityId: 'res-1', siteId: 'site-1' }],
    ['order', { type: 'order', entityId: 'order-1', siteId: 'site-1' }],
    ['rental-booking', { type: 'rental-booking', entityId: 'booking-1', bookingIds: ['booking-1', 'booking-2'] }],
    ['tab', { type: 'tab', entityId: 'tab-1', siteId: 'site-1' }],
    ['table-deposit', { type: 'table-deposit', entityId: 'td-1', restaurantId: 'restaurant-1' }],
  ])('paid %s: confirmPaidByRef(ref, the re-fetched Mollie amount)', async (_name, metadata) => {
    mockMollieGet.mockResolvedValue({
      status: 'paid',
      amount: { value: '10.49', currency: 'EUR' },
      metadata: JSON.stringify(metadata),
    })
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    expect(mockConfirm).toHaveBeenCalledWith('tr_abc123', { providerAmount: 10.49 })
    expect(mockFail).not.toHaveBeenCalled()
  })

  it('paid event without metadata still reaches confirmPaidByRef (the payable is resolved by REF)', async () => {
    mockMollieGet.mockResolvedValue({ status: 'paid', amount: { value: '5.00' }, metadata: null })
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    expect(mockConfirm).toHaveBeenCalledWith('tr_abc123', { providerAmount: 5 })
  })

  it('an orphan outcome (refunded / refund failed / unknown) is still acknowledged with 200', async () => {
    mockMollieGet.mockResolvedValue({ status: 'paid', amount: { value: '5.00' }, metadata: null })
    for (const outcome of ['orphan_refunded', 'orphan_refund_failed', 'orphan_refunding', 'unknown_ref'] as const) {
      mockConfirm.mockResolvedValue({ outcome })
      const res = await POST(makeWebhookRequest('tr_abc123'))
      expect(res.status).toBe(200)
    }
  })

  it.each(['failed', 'canceled', 'expired'])(
    '%s -> failPaymentByRef(ref) only (no per-kind write here; the guarded function checks the CURRENT ref)',
    async (status) => {
      mockMollieGet.mockResolvedValue({
        status,
        metadata: JSON.stringify({ type: 'tab', entityId: 'tab-1', siteId: 'site-1', collect: true }),
      })
      const res = await POST(makeWebhookRequest('tr_old'))
      expect(res.status).toBe(200)
      expect(mockFail).toHaveBeenCalledWith('tr_old')
      expect(mockConfirm).not.toHaveBeenCalled()
      expect(prisma.tableTab.updateMany).not.toHaveBeenCalled()
      expect(prisma.rentalBooking.updateMany).not.toHaveBeenCalled()
      expect(vi.mocked(applyTransition)).not.toHaveBeenCalled()
    },
  )

  it('stale failure (the ref is no longer current): acknowledged, nothing else touched', async () => {
    mockFail.mockResolvedValue({ outcome: 'stale' })
    mockMollieGet.mockResolvedValue({ status: 'failed', metadata: JSON.stringify({ type: 'tab', entityId: 'tab-1' }) })
    const res = await POST(makeWebhookRequest('tr_old'))
    expect(res.status).toBe(200)
    expect(mockFail).toHaveBeenCalledWith('tr_old')
  })

  it('refunded: status writes for the payable holding the ref, then fee settlement', async () => {
    vi.mocked(findPaymentEntityByRef).mockResolvedValue({ type: 'reservation', entityId: 'res-1' })
    mockMollieGet.mockResolvedValue({
      status: 'refunded',
      metadata: JSON.stringify({ type: 'reservation', entityId: 'res-1', siteId: 'site-1' }),
    })
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    // Machine pay.refund.webhook (online·complete OR collected walk-in → refunded).
    expect(vi.mocked(applyTransition)).toHaveBeenCalledWith('res-1', 'pay.refund.webhook')
    expect(mockSettleRefunded).toHaveBeenCalledWith('tr_abc123')
  })

  it('ignores non-terminal statuses (open, pending)', async () => {
    mockMollieGet.mockResolvedValue({
      status: 'open',
      metadata: JSON.stringify({ type: 'reservation', entityId: 'res-1', siteId: 'site-1' }),
    })
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(200)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockFail).not.toHaveBeenCalled()
  })

  it('returns 500 when Mollie payment fetch fails (triggers retry)', async () => {
    mockMollieGet.mockRejectedValue(new Error('Mollie API error'))
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(500)
  })

  it('returns 500 when the guarded confirm throws (Mollie retries)', async () => {
    mockMollieGet.mockResolvedValue({ status: 'paid', amount: { value: '5.00' }, metadata: null })
    mockConfirm.mockRejectedValue(new Error('db down'))
    const res = await POST(makeWebhookRequest('tr_abc123'))
    expect(res.status).toBe(500)
  })
})

// ── table-deposit: the confirmation email goes out exactly once ──────────────

describe('POST /api/webhooks/mollie — table-deposit confirmation email', () => {
  const PAYMENT_ID = 'tr_deposit99'
  const TABLE_RESERVATION_ID = 'clxk0000000000000000000000'

  const depositRow = (guestEmail: string | null) =>
    ({
      id: TABLE_RESERVATION_ID,
      guestEmail,
      guestName: 'Alice',
      from: new Date('2026-06-01T19:00:00Z'),
      to: new Date('2026-06-01T21:00:00Z'),
      partySize: 2,
      specialRequests: null,
      depositStatus: 'held',
      restaurant: { name: 'Test Restaurant', slug: 'test-restaurant', tagline: null },
    }) as any

  beforeEach(() => {
    mockFindPartnerAccount.mockResolvedValue('partner-deposit')
    mockMollieGet.mockResolvedValue({
      status: 'paid',
      amount: { value: '20.00' },
      metadata: JSON.stringify({ type: 'table-deposit', entityId: TABLE_RESERVATION_ID, restaurantId: 'restaurant-1' }),
    })
  })

  it('sends the confirmation email when THIS delivery confirmed the deposit', async () => {
    mockConfirm.mockResolvedValue({ outcome: 'confirmed', kind: 'table-deposit', entityId: TABLE_RESERVATION_ID })
    vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue(depositRow('guest@example.com'))

    await POST(makeWebhookRequest(PAYMENT_ID))

    expect(mockSendEmail).toHaveBeenCalledOnce()
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'guest@example.com', subject: expect.stringContaining('Test Restaurant') }),
    )
  })

  it('a redelivery that lost the race / found it already confirmed sends NO email', async () => {
    mockConfirm.mockResolvedValue({ outcome: 'already', kind: 'table-deposit', entityId: TABLE_RESERVATION_ID })
    vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue(depositRow('guest@example.com'))

    const res = await POST(makeWebhookRequest(PAYMENT_ID))
    expect(res.status).toBe(200)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('a deposit that had to be refunded (orphan) sends no confirmation email', async () => {
    mockConfirm.mockResolvedValue({ outcome: 'orphan_refunded', kind: 'table-deposit', entityId: TABLE_RESERVATION_ID })
    await POST(makeWebhookRequest(PAYMENT_ID))
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('does not send a confirmation email when guestEmail is absent', async () => {
    mockConfirm.mockResolvedValue({ outcome: 'confirmed', kind: 'table-deposit', entityId: TABLE_RESERVATION_ID })
    vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue(depositRow(null))
    await POST(makeWebhookRequest(PAYMENT_ID))
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('resolves the partner account then fetches the payment with a valid token', async () => {
    mockGetValidToken.mockResolvedValue('access_deposit_token')
    mockMollieGet.mockResolvedValue({ status: 'open', metadata: null })
    const res = await POST(makeWebhookRequest(PAYMENT_ID))
    expect(res.status).toBe(200)
    expect(mockFindPartnerAccount).toHaveBeenCalledWith(PAYMENT_ID)
    expect(mockGetValidToken).toHaveBeenCalledWith('partner-deposit')
    expect(mockMollieGet).toHaveBeenCalled()
  })
})
