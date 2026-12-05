import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/app/api/_lib/payment-provider', () => ({
  getPaymentStatus: vi.fn(),
  isPaymentSucceeded: (s: string) => s === 'paid' || s === 'succeeded',
  isPaymentFailed: (s: string) => ['canceled', 'expired', 'failed'].includes(s),
}))

vi.mock('@/app/api/_lib/payment-events', () => ({
  onPaymentState: vi.fn().mockResolvedValue({ outcome: 'confirmed' }),
  afterConfirmed: vi.fn().mockResolvedValue(undefined),
}))

import { POST, GET } from './route'
import prisma from '@repo/data/PrismaCient'
import { getPaymentStatus } from '@/app/api/_lib/payment-provider'
import { onPaymentState, afterConfirmed } from '@/app/api/_lib/payment-events'
import { listStaleAttempts, reconcileAttempt, retryOrphanRefunds } from '@repo/data/payment-confirm'
import { findAttemptByRef } from '@repo/data/payment-attempt'

const mockGetPaymentStatus = vi.mocked(getPaymentStatus)
const mockOnState = vi.mocked(onPaymentState)
const mockList = vi.mocked(listStaleAttempts)
const mockReconcileAttempt = vi.mocked(reconcileAttempt)

function makeRequest(secret?: string, method = 'POST') {
  const headers: Record<string, string> = {}
  if (secret) {
    headers['authorization'] = `Bearer ${secret}`
  }
  return new NextRequest('http://localhost:3002/api/reconcile', {
    method,
    headers,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.RECONCILIATION_SECRET = 'test-secret'
  delete process.env.CRON_SECRET
  vi.mocked(prisma.reservation.findMany).mockResolvedValue([])
  vi.mocked(prisma.order.findMany).mockResolvedValue([])
  vi.mocked(prisma.rentalBooking.findMany).mockResolvedValue([])
  vi.mocked(prisma.tableTab.findMany).mockResolvedValue([])
  vi.mocked(prisma.tableReservation.findMany).mockResolvedValue([])
  mockGetPaymentStatus.mockResolvedValue('paid')
  mockOnState.mockResolvedValue({ outcome: 'confirmed' })
  mockList.mockResolvedValue([])
  mockReconcileAttempt.mockResolvedValue({ action: 'pending' })
  vi.mocked(findAttemptByRef).mockResolvedValue(null)
  vi.mocked(retryOrphanRefunds).mockResolvedValue({ attempted: 0, refunded: 0, failed: 0 })
})

describe('POST /api/reconcile', () => {
  it('returns 503 when RECONCILIATION_SECRET is not configured', async () => {
    delete process.env.RECONCILIATION_SECRET
    const res = await POST(makeRequest('anything'))
    expect(res.status).toBe(503)
  })

  it('returns 401 when authorization header is missing', async () => {
    const res = await POST(makeRequest())
    expect(res.status).toBe(401)
  })

  it('returns 401 when authorization header has wrong secret', async () => {
    const res = await POST(makeRequest('wrong-secret'))
    expect(res.status).toBe(401)
  })

  it('returns ok with empty results when no stuck payments', async () => {
    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('ok')
    expect(body.checked.reservations).toBe(0)
    expect(body.checked.orders).toBe(0)
  })

  it('processes a stuck reservation whose payment succeeded (incl. demo)', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'res-1', paymentRef: 'pi_demo_123', status: 'processing' } as any,
    ])
    mockGetPaymentStatus.mockResolvedValue('succeeded')

    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    expect(mockOnState).toHaveBeenCalledWith(null, 'pi_demo_123', 'paid')
    const body = await res.json()
    expect(body.results.reservations.processed).toBe(1)
  })

  it('marks a stuck reservation as failed when the payment failed', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'res-1', paymentRef: 'tr_abc', status: 'processing' } as any,
    ])
    mockGetPaymentStatus.mockResolvedValue('canceled')

    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    // Guarded fail keyed by the ref (the machine pay.fail runs inside the data layer)
    expect(mockOnState).toHaveBeenCalledWith(null, 'tr_abc', 'failed')
  })

  it('leaves a still-pending reservation untouched', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'res-1', paymentRef: 'tr_abc', status: 'processing' } as any,
    ])
    mockGetPaymentStatus.mockResolvedValue('pending')

    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    expect(mockOnState).not.toHaveBeenCalled()
  })

  it('processes a stuck order whose payment succeeded', async () => {
    vi.mocked(prisma.order.findMany).mockResolvedValue([
      { id: 'order-1', paymentRef: 'tr_def', status: 'processing' } as any,
    ])
    mockGetPaymentStatus.mockResolvedValue('paid')

    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    expect(mockOnState).toHaveBeenCalledWith(null, 'tr_def', 'paid')
    const body = await res.json()
    expect(body.results.orders.processed).toBe(1)
  })

  it('counts errors when processing fails', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'res-1', paymentRef: 'pi_demo_123', status: 'processing' } as any,
    ])
    mockGetPaymentStatus.mockResolvedValue('succeeded')
    mockOnState.mockRejectedValue(new Error('DB error'))

    const res = await POST(makeRequest('test-secret'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results.reservations.errors).toBe(1)
  })
})

describe('reconcile auth (cron)', () => {
  it('accepts CRON_SECRET when RECONCILIATION_SECRET is unset', async () => {
    delete process.env.RECONCILIATION_SECRET
    process.env.CRON_SECRET = 'cron-secret'
    const res = await POST(makeRequest('cron-secret'))
    expect(res.status).toBe(200)
  })

  it('accepts either secret when both are set, rejects others', async () => {
    process.env.CRON_SECRET = 'cron-secret'
    expect((await POST(makeRequest('cron-secret'))).status).toBe(200)
    expect((await POST(makeRequest('test-secret'))).status).toBe(200)
    expect((await POST(makeRequest('nope'))).status).toBe(401)
  })

  it('returns 503 only when neither secret is configured', async () => {
    delete process.env.RECONCILIATION_SECRET
    expect((await POST(makeRequest('x'))).status).toBe(503)
  })

  it('GET behaves like POST (Vercel cron issues GET)', async () => {
    vi.mocked(prisma.reservation.findMany).mockResolvedValue([
      { id: 'res-1', paymentRef: 'tr_abc', status: 'processing' } as any,
    ])
    const res = await GET(makeRequest('test-secret', 'GET'))
    expect(res.status).toBe(200)
    expect(mockOnState).toHaveBeenCalledWith(null, 'tr_abc', 'paid')
    expect((await GET(makeRequest(undefined, 'GET'))).status).toBe(401)
  })
})

describe('reconcile — rentals, tabs, deposits (payables with NO attempt row: legacy status check -> guarded handlers)', () => {
  const cases = [
    { key: 'rentals' as const, model: () => prisma.rentalBooking, row: { id: 'rb-1', paymentRef: 'tr_rb', status: 'processing' } },
    { key: 'tabs' as const, model: () => prisma.tableTab, row: { id: 'tab-1', paymentRef: 'tr_tab', status: 'pending_payment' } },
    { key: 'deposits' as const, model: () => prisma.tableReservation, row: { id: 'td-1', paymentRef: 'tr_td', depositStatus: 'pending' } },
  ]

  for (const c of cases) {
    it(`${c.key}: confirms a paid stuck entity via onPaymentState`, async () => {
      vi.mocked(c.model().findMany as any).mockResolvedValue([c.row])
      mockGetPaymentStatus.mockResolvedValue('paid')

      const body = await (await POST(makeRequest('test-secret'))).json()
      expect(mockOnState).toHaveBeenCalledWith(null, c.row.paymentRef, 'paid')
      expect(body.results[c.key].processed).toBe(1)
      expect(body.checked[c.key]).toBe(1)
    })

    // A pre-ledger rental has no attempt to say collect-vs-online: its failure stays with webhook/poll.
    it.skipIf(c.key === 'rentals')(`${c.key}: fails an expired stuck entity`, async () => {
      vi.mocked(c.model().findMany as any).mockResolvedValue([c.row])
      mockOnState.mockResolvedValue({ outcome: 'failed' })
      mockGetPaymentStatus.mockResolvedValue('expired')

      const body = await (await POST(makeRequest('test-secret'))).json()
      expect(mockOnState).toHaveBeenCalledWith(null, c.row.paymentRef, 'failed')
      expect(body.results[c.key].failed).toBe(1)
    })

    it(`${c.key}: leaves a pending one alone`, async () => {
      vi.mocked(c.model().findMany as any).mockResolvedValue([c.row])
      mockGetPaymentStatus.mockResolvedValue('open')

      const body = await (await POST(makeRequest('test-secret'))).json()
      expect(mockOnState).not.toHaveBeenCalled()
      expect(body.results[c.key]).toEqual({ processed: 0, failed: 0, errors: 0 })
    })

    it(`${c.key}: skips demo and viva_ refs`, async () => {
      vi.mocked(c.model().findMany as any).mockResolvedValue([
        { ...c.row, paymentRef: 'pi_demo_1' },
        { ...c.row, paymentRef: 'viva_abc' },
      ])
      await POST(makeRequest('test-secret'))
      expect(mockGetPaymentStatus).not.toHaveBeenCalled()
    })
  }

  it('leaves a failed/expired legacy rental untouched (no attempt = no collect-vs-online context)', async () => {
    vi.mocked(prisma.rentalBooking.findMany).mockResolvedValue([
      { id: 'rb-1', paymentRef: 'tr_rb', status: 'processing' } as any,
    ])
    for (const st of ['expired', 'failed', 'canceled']) {
      mockGetPaymentStatus.mockResolvedValue(st)
      const body = await (await POST(makeRequest('test-secret'))).json()
      expect(body.results.rentals).toEqual({ processed: 0, failed: 0, errors: 0 })
    }
    expect(mockOnState).not.toHaveBeenCalled()
  })

  it('sweeps a rental payment group once, not once per booking', async () => {
    vi.mocked(prisma.rentalBooking.findMany).mockResolvedValue([
      { id: 'rb-1', paymentRef: 'tr_grp' } as any,
      { id: 'rb-2', paymentRef: 'tr_grp' } as any,
    ])
    await POST(makeRequest('test-secret'))
    expect(mockOnState).toHaveBeenCalledTimes(1)
  })

  it('an error in one item does not stop the rest of the sweep', async () => {
    vi.mocked(prisma.tableTab.findMany).mockResolvedValue([
      { id: 'tab-1', paymentRef: 'tr_a' } as any,
      { id: 'tab-2', paymentRef: 'tr_b' } as any,
    ])
    vi.mocked(prisma.tableReservation.findMany).mockResolvedValue([
      { id: 'td-1', paymentRef: 'tr_c' } as any,
    ])
    mockOnState.mockRejectedValueOnce(new Error('boom'))

    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.tabs).toEqual({ processed: 1, failed: 0, errors: 1 })
    expect(body.results.deposits.processed).toBe(1)
  })

  it('counts an error when neither a payable nor an attempt knows the ref (unknown_ref)', async () => {
    vi.mocked(prisma.tableTab.findMany).mockResolvedValue([{ id: 'tab-1', paymentRef: 'tr_a' } as any])
    mockOnState.mockResolvedValue({ outcome: 'unknown_ref' })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.tabs.errors).toBe(1)
  })
})

describe('reconcile — attempt-driven sweep (track 036 M5)', () => {
  const attempt = (kind: string, ref: string | null, extra: Record<string, unknown> = {}) =>
    ({ id: `pa_${kind}`, kind, ref, status: 'open', partnerAccountId: 'p1', ...extra }) as any

  it('lists stale attempts bounded and oldest-first (take 50, 15 min), scoped to the site', async () => {
    const SITE = 'ce2e000000000000000000001'
    await POST(new NextRequest(`http://localhost:3002/api/reconcile?siteId=${SITE}`, {
      method: 'POST', headers: { authorization: 'Bearer test-secret' },
    }))
    expect(mockList).toHaveBeenCalledWith({ olderThanMs: 15 * 60 * 1000, siteId: SITE, take: 50 })
    expect(retryOrphanRefunds).toHaveBeenCalledWith({ siteId: SITE, take: 50 })
  })

  it('without ?siteId= the attempt sweep and the orphan-refund retry are global', async () => {
    await POST(makeRequest('test-secret'))
    expect(mockList).toHaveBeenCalledWith({ olderThanMs: 15 * 60 * 1000, siteId: undefined, take: 50 })
  })

  it('maps each attempt into the bucket of its kind', async () => {
    mockList.mockResolvedValue([
      attempt('reservation', 'tr_1'),
      attempt('order', 'tr_2'),
      attempt('rental-booking', 'tr_3'),
      attempt('tab', 'tr_4'),
      attempt('table-deposit', 'tr_5'),
    ])
    mockReconcileAttempt.mockResolvedValue({ action: 'confirmed', result: { outcome: 'confirmed', kind: 'order' } })
    const body = await (await POST(makeRequest('test-secret'))).json()
    for (const k of ['reservations', 'orders', 'rentals', 'tabs', 'deposits']) {
      expect(body.results[k]).toEqual({ processed: 1, failed: 0, errors: 0 })
    }
    expect(body.checked.attempts).toBe(5)
  })

  it('a FAILED rental group is rentals.failed=1 and a failed deposit deposits.failed=1', async () => {
    mockList.mockResolvedValue([attempt('rental-booking', 'tr_rb'), attempt('table-deposit', 'tr_td')])
    mockReconcileAttempt.mockResolvedValue({ action: 'failed', result: { outcome: 'failed' } })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.rentals).toEqual({ processed: 0, failed: 1, errors: 0 })
    expect(body.results.deposits).toEqual({ processed: 0, failed: 1, errors: 0 })
  })

  it('a released (wedged) tab claim counts as tabs.failed; a provider error as errors; pending as nothing', async () => {
    mockList.mockResolvedValue([attempt('tab', null, { status: 'creating' }), attempt('order', 'tr_o'), attempt('reservation', 'tr_r')])
    mockReconcileAttempt
      .mockResolvedValueOnce({ action: 'released' })
      .mockResolvedValueOnce({ action: 'error' })
      .mockResolvedValueOnce({ action: 'pending' })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.tabs).toEqual({ processed: 0, failed: 1, errors: 0 })
    expect(body.results.orders).toEqual({ processed: 0, failed: 0, errors: 1 })
    expect(body.results.reservations).toEqual({ processed: 0, failed: 0, errors: 0 })
  })

  it('an attempt whose payable is gone and was refunded counts as processed', async () => {
    mockList.mockResolvedValue([attempt('reservation', 'tr_gone')])
    mockReconcileAttempt.mockResolvedValue({ action: 'orphan_refunded', result: { outcome: 'orphan_refunded' } })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.reservations.processed).toBe(1)
  })

  it('a confirmed deposit attempt sends its confirmation email through afterConfirmed (once)', async () => {
    mockList.mockResolvedValue([attempt('table-deposit', 'tr_td')])
    const result = { outcome: 'confirmed', kind: 'table-deposit', entityId: 'td-1' }
    mockReconcileAttempt.mockResolvedValue({ action: 'confirmed', result: result as any })
    await POST(makeRequest('test-secret'))
    expect(afterConfirmed).toHaveBeenCalledTimes(1)
    expect(afterConfirmed).toHaveBeenCalledWith(result)
  })

  it('card-present (viva_) attempts are never swept here', async () => {
    mockList.mockResolvedValue([attempt('reservation', 'viva_abc')])
    await POST(makeRequest('test-secret'))
    expect(mockReconcileAttempt).not.toHaveBeenCalled()
  })

  it('a payable already driven through its attempt is not swept a second time', async () => {
    mockList.mockResolvedValue([attempt('order', 'tr_dup')])
    vi.mocked(prisma.order.findMany).mockResolvedValue([{ id: 'o1', paymentRef: 'tr_dup' } as any])
    await POST(makeRequest('test-secret'))
    expect(mockReconcileAttempt).toHaveBeenCalledTimes(1)
    expect(mockGetPaymentStatus).not.toHaveBeenCalled()
    expect(mockOnState).not.toHaveBeenCalled()
  })

  it('a stuck payable WITH an active attempt (the payable was backdated, the attempt is fresh) is driven through the attempt', async () => {
    vi.mocked(prisma.rentalBooking.findMany).mockResolvedValue([{ id: 'rb-1', paymentRef: 'tr_rb' } as any])
    vi.mocked(findAttemptByRef).mockResolvedValue(attempt('rental-booking', 'tr_rb'))
    mockReconcileAttempt.mockResolvedValue({ action: 'failed', result: { outcome: 'failed' } })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(mockReconcileAttempt).toHaveBeenCalledTimes(1)
    expect(mockGetPaymentStatus).not.toHaveBeenCalled()
    expect(body.results.rentals).toEqual({ processed: 0, failed: 1, errors: 0 })
  })

  it('one failing attempt does not stop the sweep; it is counted in its bucket', async () => {
    mockList.mockResolvedValue([attempt('order', 'tr_a'), attempt('order', 'tr_b')])
    mockReconcileAttempt.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ action: 'confirmed', result: { outcome: 'confirmed' } })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.results.orders).toEqual({ processed: 1, failed: 0, errors: 1 })
  })

  it('reports the orphan-refund retry result', async () => {
    vi.mocked(retryOrphanRefunds).mockResolvedValue({ attempted: 2, refunded: 1, failed: 1 })
    const body = await (await POST(makeRequest('test-secret'))).json()
    expect(body.orphanRefunds).toEqual({ attempted: 2, refunded: 1, failed: 1 })
  })
})

describe('reconcile — optional ?siteId= scope (track 036)', () => {
  const SITE = 'ce2e000000000000000000001'
  const scoped = (siteId: string) =>
    new NextRequest(`http://localhost:3002/api/reconcile?siteId=${siteId}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-secret' },
    })
  const whereOf = (model: { findMany: unknown }) =>
    (vi.mocked(model.findMany as (...a: any[]) => any).mock.calls[0]![0] as { where: Record<string, unknown> }).where

  it('without the parameter every sweep is global (no site filter)', async () => {
    await POST(makeRequest('test-secret'))
    for (const model of [prisma.reservation, prisma.order, prisma.rentalBooking, prisma.tableTab, prisma.tableReservation]) {
      const where = whereOf(model)
      expect(where).not.toHaveProperty('siteId')
      expect(where).not.toHaveProperty('OR')
      expect(where).not.toHaveProperty('restaurant')
    }
  })

  it('scopes the site-keyed kinds on siteId, tabs and deposits through the restaurant link', async () => {
    const res = await POST(scoped(SITE))
    expect(res.status).toBe(200)
    expect((await res.json()).siteId).toBe(SITE)

    expect(whereOf(prisma.reservation)).toMatchObject({ siteId: SITE, status: 'processing' })
    expect(whereOf(prisma.order)).toMatchObject({ siteId: SITE, status: 'processing' })
    expect(whereOf(prisma.rentalBooking)).toMatchObject({ siteId: SITE, status: 'processing' })
    expect(whereOf(prisma.tableTab)).toMatchObject({
      OR: [{ siteId: SITE }, { restaurant: { siteId: SITE } }],
      status: 'pending_payment',
    })
    expect(whereOf(prisma.tableReservation)).toMatchObject({
      restaurant: { siteId: SITE },
      depositStatus: 'pending',
    })
  })

  it('rejects a malformed siteId without sweeping anything', async () => {
    const res = await POST(scoped('not-an-id'))
    expect(res.status).toBe(400)
    expect(prisma.reservation.findMany).not.toHaveBeenCalled()
  })

  it('the scope is never reachable without the secret', async () => {
    const res = await POST(new NextRequest(`http://localhost:3002/api/reconcile?siteId=${SITE}`, { method: 'POST' }))
    expect(res.status).toBe(401)
    expect(prisma.reservation.findMany).not.toHaveBeenCalled()
  })
})
