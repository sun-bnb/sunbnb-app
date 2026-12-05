/**
 * Tests for GET /api/cron/table-deposit-cleanup (track 036 M2: the cleanup closes the provider
 * checkout first, deletes only `deletable` holds and CONFIRMS a hold the provider says is paid).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/flags', () => ({ isFlagEnabled: vi.fn().mockResolvedValue(true) }))
vi.mock('@repo/table-reservations-core', () => ({ cleanupStalePendingDeposits: vi.fn() }))
vi.mock('@/app/api/_lib/payment-events', () => ({ onPaymentState: vi.fn() }))

import { GET } from './route'
import { isFlagEnabled } from '@/app/flags'
import { cleanupStalePendingDeposits } from '@repo/table-reservations-core'
import { onPaymentState } from '@/app/api/_lib/payment-events'
import { abandonDepositCheckout } from '@repo/data/payment-abandon'

const req = (secret?: string) =>
  new Request('http://localhost:3002/api/cron/table-deposit-cleanup', {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  })

beforeEach(() => {
  vi.clearAllMocks()
  process.env.CRON_SECRET = 'cron'
  vi.mocked(isFlagEnabled).mockResolvedValue(true)
  vi.mocked(cleanupStalePendingDeposits).mockResolvedValue({ removed: 0, paid: [], skipped: 0 })
  vi.mocked(onPaymentState).mockResolvedValue({ outcome: 'confirmed' })
})

describe('GET /api/cron/table-deposit-cleanup', () => {
  it('503 without CRON_SECRET, 401 with a wrong one', async () => {
    delete process.env.CRON_SECRET
    expect((await GET(req('x'))).status).toBe(503)
    process.env.CRON_SECRET = 'cron'
    expect((await GET(req('nope'))).status).toBe(401)
    expect(cleanupStalePendingDeposits).not.toHaveBeenCalled()
  })

  it('flag off -> skipped, nothing cleaned', async () => {
    vi.mocked(isFlagEnabled).mockResolvedValue(false)
    expect(await (await GET(req('cron'))).json()).toMatchObject({ skipped: 'flag_off', removed: 0 })
    expect(cleanupStalePendingDeposits).not.toHaveBeenCalled()
  })

  it('reaps stale holds after 20 minutes and reports removed / skipped', async () => {
    vi.mocked(cleanupStalePendingDeposits).mockResolvedValue({ removed: 3, paid: [], skipped: 1 })
    const body = await (await GET(req('cron'))).json()
    expect(cleanupStalePendingDeposits).toHaveBeenCalledWith(20, abandonDepositCheckout)
    expect(body).toMatchObject({ ok: true, removed: 3, confirmed: 0, skipped: 1 })
    expect(onPaymentState).not.toHaveBeenCalled()
  })

  it('a hold the provider says is PAID is confirmed through the guarded path (not deleted)', async () => {
    vi.mocked(cleanupStalePendingDeposits).mockResolvedValue({
      removed: 0, paid: [{ id: 'td-1', ref: 'tr_paid1' }, { id: 'td-2', ref: 'tr_paid2' }], skipped: 0,
    })
    vi.mocked(onPaymentState)
      .mockResolvedValueOnce({ outcome: 'confirmed' })
      .mockResolvedValueOnce({ outcome: 'already' })
    const body = await (await GET(req('cron'))).json()
    expect(onPaymentState).toHaveBeenCalledWith(null, 'tr_paid1', 'paid')
    expect(onPaymentState).toHaveBeenCalledWith(null, 'tr_paid2', 'paid')
    expect(body.confirmed).toBe(1)
  })

  it('one failing confirm does not stop the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(cleanupStalePendingDeposits).mockResolvedValue({
      removed: 0, paid: [{ id: 'a', ref: 'tr_a' }, { id: 'b', ref: 'tr_b' }], skipped: 0,
    })
    vi.mocked(onPaymentState).mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ outcome: 'confirmed' })
    const body = await (await GET(req('cron'))).json()
    expect(onPaymentState).toHaveBeenCalledTimes(2)
    expect(body.confirmed).toBe(1)
  })
})
