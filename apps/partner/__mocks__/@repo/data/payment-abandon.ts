import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/payment-abandon (track 036 M2).
 *
 * The real module asks the payment provider (and the attempt ledger) before a stale checkout is
 * garbage-collected. Default: every requested id is `deletable` (nothing paid, nothing in flight).
 * Override per test with `mockResolvedValueOnce({ id: { verdict: 'paid', paidRef: 'tr_x' } })`.
 */
export const abandonCheckout = vi.fn(async (_kind: string, ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, { verdict: 'deletable' as const }])),
)

export const abandonDepositCheckout = vi.fn(async (ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, { verdict: 'deletable' as const }])),
)
