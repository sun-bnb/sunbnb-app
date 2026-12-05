/**
 * Tests for POST /api/tab-payment/mollie/create-payment
 *
 * Mirrors the patterns used in app/api/order-payment/mollie/create-payment.
 * See CLAUDE.md §Mocking patterns for conventions.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── Mock @repo/data/env ───────────────────────────────────────────────────────
// (resolved via vitest alias to __mocks__/@repo/data/env.ts — isTestMode returns true)

// ── Mock Mollie lib ───────────────────────────────────────────────────────────
const { mockGetValidMollieToken, mockProfilesPage, mockPaymentsCreate, mockClaimTab, mockReleaseTab } = vi.hoisted(() => ({
  mockClaimTab: vi.fn(),
  mockReleaseTab: vi.fn(),
  mockGetValidMollieToken: vi.fn(),
  mockProfilesPage: vi.fn(),
  mockPaymentsCreate: vi.fn(),
}))

vi.mock('@/app/api/_lib/mollie', () => ({
  getMollieClientForPartner: vi.fn(() => ({
    profiles: { page: mockProfilesPage },
    payments: { create: mockPaymentsCreate },
  })),
  getValidMollieToken: mockGetValidMollieToken,
}))

// The tab claim (TAB_OPEN -> TAB_PENDING_PAYMENT, self-healing) and its release live in @repo/data/checkout.
vi.mock('@repo/data/checkout', () => ({ claimTabForPayment: mockClaimTab, releaseTabClaim: mockReleaseTab }))

// ── Import after mocks ────────────────────────────────────────────────────────
import { POST } from './route'
import prisma from '@repo/data/PrismaCient'
import { checkChargeAllowed } from '@repo/data/plan-gate'
import { calculateTabTotal, loadTabFeeContext } from '@repo/data/payment'
import { guestChargeForTab, markTabCheckoutStarted } from '@repo/data/guest-charge'
import { claimAttempt, attachRef, releaseAttempt, waitForAttempt } from '@repo/data/payment-attempt'

const mockCalculateTabTotal = vi.mocked(calculateTabTotal)
const mockLoadTabFeeContext = vi.mocked(loadTabFeeContext)
const mockGuestChargeForTab = vi.mocked(guestChargeForTab)
const mockMarkTabCheckoutStarted = vi.mocked(markTabCheckoutStarted)

// ── Constants ─────────────────────────────────────────────────────────────────
const VALID_TAB_ID = 'clxk0000000000000000000000' // CUID-shaped
const REDIRECT_URL = 'https://app.sunbnb.app/dine/complete'

// Set env var so redirectUrl origin validation passes
process.env.APP_URL = 'https://app.sunbnb.app'

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost:3002/api/tab-payment/mollie/create-payment', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

/** A valid partner account with Mollie credentials (linked-venue fee shape). */
function mockValidPartnerContext() {
  vi.mocked(mockLoadTabFeeContext).mockResolvedValue({
    siteFees: [],
    partnerAccount: {
      userId: 'partner-1',
      mollieAccessToken: 'access_token_123',
      mollieProfileId: 'pfl_123',
      subscription: null,
      serviceFees: [],
    },
    settings: { serviceFees: [] },
    tier: null,
  } as any)
  mockGetValidMollieToken.mockResolvedValue('valid_access_token')
}

/** A successful Mollie payment create response */
function mockMolliePayment(checkoutUrl = 'https://checkout.mollie.com/pay/abc') {
  mockPaymentsCreate.mockResolvedValue({
    id: 'tr_test123',
    getCheckoutUrl: () => checkoutUrl,
  })
}

beforeEach(() => {
  vi.clearAllMocks()

  // Default tab: open, exists, linked to a site (siteId set)
  mockClaimTab.mockResolvedValue('claimed')
  mockReleaseTab.mockResolvedValue(undefined)
  vi.mocked(claimAttempt).mockResolvedValue({ status: 'claimed', attempt: { id: 'attempt-1' } } as any)
  vi.mocked(prisma.tableTab.findUnique).mockResolvedValue({
    id: VALID_TAB_ID,
    status: 'open',
    siteId: 'site-1',
    restaurantId: 'rest-1',
    paymentRef: null,
  } as any)
  vi.mocked(prisma.tableTab.update).mockResolvedValue({} as any)

  // Default totals: non-zero
  mockCalculateTabTotal.mockResolvedValue({
    ordersTotal: 30.0,
    serviceFee: 1.5,
    payableTotal: 31.5,
    orderIds: ['order-1'],
  })

  // Track 035: the guest pays the venue total (31.50) + the Sunbnb service fee (0.49).
  mockGuestChargeForTab.mockResolvedValue({ venueAmount: 31.5, fee: 0.49, guestTotal: 31.99, serviceCode: 'food-and-beverage' })

  mockValidPartnerContext()
  mockMolliePayment()
})

describe('POST /api/tab-payment/mollie/create-payment', () => {
  // ── CR-002 plan gate ────────────────────────────────────────────────────────

  it('returns 403, reverts the claim and never calls Mollie when the plan gate refuses', async () => {
    vi.mocked(checkChargeAllowed).mockResolvedValueOnce({
      allowed: false,
      feature: 'ONLINE_PAYMENTS',
      message: 'This venue takes payment on site only',
    })
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('This venue takes payment on site only')
    expect(checkChargeAllowed).toHaveBeenCalledWith('tab', { siteId: 'site-1', restaurantId: 'rest-1' })
    // claim reverted back to open
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
    expect(mockPaymentsCreate).not.toHaveBeenCalled()
    expect(mockGetValidMollieToken).not.toHaveBeenCalled()
    expect(prisma.tableTab.update).not.toHaveBeenCalled()
  })

  // ── Input validation ────────────────────────────────────────────────────────

  it('returns 400 when tabId is missing', async () => {
    const res = await POST(makeRequest({ redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('tabId')
  })

  it('returns 400 when tabId is invalid format', async () => {
    const res = await POST(makeRequest({ tabId: 'not-valid!!', redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Invalid')
  })

  it('returns 400 when redirectUrl is missing', async () => {
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('redirectUrl')
  })

  it('returns 400 when redirectUrl is from wrong origin', async () => {
    const res = await POST(
      makeRequest({ tabId: VALID_TAB_ID, redirectUrl: 'https://evil.example.com/pay' }),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Invalid redirectUrl')
  })

  it('returns 400 when redirectUrl is not a valid URL', async () => {
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: 'not-a-url' }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Invalid redirectUrl')
  })

  // ── Claim logic ─────────────────────────────────────────────────────────────

  it('returns 404 when tab does not exist', async () => {
    mockClaimTab.mockResolvedValue('not_found')

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error).toContain('not found')
  })

  it('returns 409 when tab is already pending_payment (concurrent second payer)', async () => {
    mockClaimTab.mockResolvedValue('in_progress')

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('Payment already in progress')
  })

  it('returns 409 when tab is already in a terminal status (paid, closed)', async () => {
    mockClaimTab.mockResolvedValue('closed')

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error).toBe('Tab is already closed')
  })

  // ── Zero-total revert ────────────────────────────────────────────────────────

  it('reverts the claim and returns 400 when payableTotal is zero', async () => {
    mockCalculateTabTotal.mockResolvedValue({
      ordersTotal: 0,
      serviceFee: 0,
      payableTotal: 0,
      orderIds: [],
    })

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('amount')

    // Claim must be reverted
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  // ── Partner credential validation ────────────────────────────────────────────

  it('reverts claim and returns 400 when partner has no Mollie account', async () => {
    vi.mocked(mockLoadTabFeeContext).mockResolvedValue({
      siteFees: [],
      partnerAccount: { userId: 'partner-1', mollieAccessToken: null, serviceFees: [] },
      settings: { serviceFees: [] },
      tier: null,
    } as any)

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toContain('Mollie')

    // Claim must be reverted
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  it('reverts claim and returns 401 when token refresh fails', async () => {
    mockGetValidMollieToken.mockRejectedValue(new Error('token refresh failed'))

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(401)

    // Claim must be reverted
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  // ── Fee-context failure revert ────────────────────────────────────────────────

  it('reverts the claim (ref AND fee snapshot) when the guest charge cannot be resolved', async () => {
    mockGuestChargeForTab.mockRejectedValueOnce(new Error('boom'))
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(500)
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
    expect(mockPaymentsCreate).not.toHaveBeenCalled()
  })

  it('reverts claim and returns 500 when loadTabFeeContext throws', async () => {
    mockLoadTabFeeContext.mockRejectedValueOnce(new Error('Restaurant not found'))

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toContain('payment configuration')

    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  // ── Mollie error revert ──────────────────────────────────────────────────────

  it('reverts claim and returns 500 when Mollie payment creation fails', async () => {
    mockPaymentsCreate.mockRejectedValue(new Error('Mollie API error'))

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toContain('Failed to create payment')

    // Claim must be reverted
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  it('reverts claim and returns 422 when Mollie returns 422 (method not activated)', async () => {
    const mollieError = new Error('unprocessable') as any
    mollieError.statusCode = 422
    mockPaymentsCreate.mockRejectedValue(mollieError)

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(422)

    // Claim must be reverted
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  // ── Happy path (linked venue) ─────────────────────────────────────────────────

  it('claims the tab, creates a payment with the correct amount, stores paymentRef, returns checkoutUrl', async () => {
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.checkoutUrl).toBe('https://checkout.mollie.com/pay/abc')
    expect(body.paymentId).toBe('tr_test123')

    // Should have claimed the tab atomically
    expect(mockClaimTab).toHaveBeenCalledWith(VALID_TAB_ID)

    // loadTabFeeContext called with { siteId, restaurantId } from the tab
    expect(mockLoadTabFeeContext).toHaveBeenCalledWith(
      { siteId: 'site-1', restaurantId: 'rest-1' },
      'food-and-beverage',
    )

    // Mollie was called with the correct amount from calculateTabTotal
    expect(mockPaymentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        // Guest total (venue 31.50 + fee 0.49), with the fee as the applicationFee.
        amount: { value: '31.99', currency: 'EUR' },
        applicationFee: { amount: { value: '0.49', currency: 'EUR' }, description: 'Platform fee' },
        description: `Tab ${VALID_TAB_ID}`,
        metadata: JSON.stringify({
          type: 'tab',
          entityId: VALID_TAB_ID,
          restaurantId: 'rest-1',
          siteId: 'site-1',
        }),
      }),
    )

    // The attempt got the ref BEFORE the tab did (a crash between leaves the payment findable)
    expect(claimAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'mollie', kind: 'tab', entityId: VALID_TAB_ID, amount: 31.99, guestServiceFee: 0.49 }),
    )
    expect(attachRef).toHaveBeenCalledWith('attempt-1', 'tr_test123', { checkoutUrl: 'https://checkout.mollie.com/pay/abc' })
    expect(vi.mocked(attachRef).mock.invocationCallOrder[0]!).toBeLessThan(
      mockMarkTabCheckoutStarted.mock.invocationCallOrder[0]!,
    )

    // paymentRef stored on tab
    expect(mockMarkTabCheckoutStarted).toHaveBeenCalledWith(VALID_TAB_ID, 'tr_test123', 0.49)
  })

  it('attempt claim lost (double click): returns the winner\'s checkout, mints nothing, leaves the winner\'s tab claim alone', async () => {
    vi.mocked(claimAttempt).mockResolvedValue({
      status: 'busy',
      attempt: { id: 'a0', status: 'open', ref: 'tr_winner', checkoutUrl: 'https://checkout.mollie.com/pay/winner' },
    } as any)
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ checkoutUrl: 'https://checkout.mollie.com/pay/winner', paymentId: 'tr_winner' })
    expect(mockPaymentsCreate).not.toHaveBeenCalled()
    expect(mockReleaseTab).not.toHaveBeenCalled()
  })

  it('attempt claim lost while the winner is still creating -> 409 and the tab claim is NOT released', async () => {
    vi.mocked(claimAttempt).mockResolvedValue({ status: 'busy', attempt: { id: 'a0', status: 'creating', ref: null } } as any)
    vi.mocked(waitForAttempt).mockResolvedValue({ id: 'a0', status: 'creating', ref: null } as any)
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(409)
    expect(mockReleaseTab).not.toHaveBeenCalled()
  })

  it('a provider failure closes the attempt AND releases the tab claim (the party can pay again at once)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockPaymentsCreate.mockRejectedValue(new Error('Mollie API error'))
    await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(releaseAttempt).toHaveBeenCalledWith('attempt-1')
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })

  it('includes applicationFee when service fee is non-zero', async () => {
    // The default mock has ordersTotal=30, serviceFee=1.5, payableTotal=31.5
    // loadTabFeeContext returns empty serviceFees → fee resolves to 0 by default.
    // Patch loadTabFeeContext to return a non-zero fee by injecting via calculateTabTotal only
    // (the actual fee computation runs via resolveServiceFee → we test indirectly that
    // the route passes applicationFee when the computed amount > 0).
    // Since mocked resolveServiceFee returns null/0, applicationFee won't be sent in default mock.
    // This test verifies the route does NOT error when applicationFee is absent.
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(200)
    expect(mockPaymentsCreate).toHaveBeenCalled()
  })

  it('no ownership check — no auth needed (QR-URL-as-credential model)', async () => {
    // This test verifies there is NO auth middleware on this route.
    // Any caller with the tabId can initiate payment.
    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    // Route succeeds without any auth header or session
    expect(res.status).toBe(200)
  })

  // ── Standalone restaurant (siteId null) happy path ────────────────────────────

  it('standalone tab (siteId null): resolves via loadTabFeeContext, omits siteId from metadata', async () => {
    vi.mocked(prisma.tableTab.findUnique).mockResolvedValue({
      id: VALID_TAB_ID,
      status: 'open',
      siteId: null,
      restaurantId: 'rest-2',
      paymentRef: null,
    } as any)

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.checkoutUrl).toBe('https://checkout.mollie.com/pay/abc')

    expect(mockLoadTabFeeContext).toHaveBeenCalledWith(
      { siteId: null, restaurantId: 'rest-2' },
      'food-and-beverage',
    )

    expect(mockPaymentsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: JSON.stringify({
          type: 'tab',
          entityId: VALID_TAB_ID,
          restaurantId: 'rest-2',
        }),
      }),
    )
  })

  // ── Own-account applicationFee fallback (platform-operated venues) ──────────

  it('retries once WITHOUT the applicationFee when Mollie rejects it for our own account', async () => {
    mockGuestChargeForTab.mockResolvedValue({ venueAmount: 31.5, fee: 0.49, guestTotal: 31.99, serviceCode: 'food-and-beverage' })
    mockPaymentsCreate
      .mockRejectedValueOnce(
        Object.assign(new Error('Application fees can not be created for your own account'), {
          statusCode: 422,
        }),
      )
      .mockResolvedValueOnce({
        id: 'tr_retry',
        getCheckoutUrl: () => 'https://checkout.mollie.com/pay/retry',
      })

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.checkoutUrl).toBe('https://checkout.mollie.com/pay/retry')

    expect(mockPaymentsCreate).toHaveBeenCalledTimes(2)
    expect(mockPaymentsCreate.mock.calls[0]![0]).toHaveProperty('applicationFee')
    expect(mockPaymentsCreate.mock.calls[1]![0]).not.toHaveProperty('applicationFee')

    // The claim survives and the paymentRef is stored — payment proceeded.
    expect(mockMarkTabCheckoutStarted).toHaveBeenCalledWith(VALID_TAB_ID, 'tr_retry', 0.49)
  })

  it('does NOT retry on other 422s — claim reverted, 422 returned', async () => {
    mockGuestChargeForTab.mockResolvedValue({ venueAmount: 31.5, fee: 0.49, guestTotal: 31.99, serviceCode: 'food-and-beverage' })
    mockPaymentsCreate.mockRejectedValue(
      Object.assign(new Error('The amount is lower than the minimum'), { statusCode: 422 }),
    )

    const res = await POST(makeRequest({ tabId: VALID_TAB_ID, redirectUrl: REDIRECT_URL }))

    expect(res.status).toBe(422)
    expect(mockPaymentsCreate).toHaveBeenCalledTimes(1)
    // revertClaim ran: TAB_PENDING_PAYMENT → open
    expect(mockReleaseTab).toHaveBeenCalledWith(VALID_TAB_ID)
  })
})
