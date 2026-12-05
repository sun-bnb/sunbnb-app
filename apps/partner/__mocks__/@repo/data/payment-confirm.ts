import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/payment-confirm (track 036 M4/M5/M8).
 *
 * The real module confirms / fails / refunds payables against the DB and the providers. Defaults
 * model the quiet path: a confirm succeeds, nothing is stale.
 */
export const confirmPaidByRef = vi.fn().mockResolvedValue({ outcome: 'confirmed' as const })

export const failPaymentByRef = vi.fn().mockResolvedValue({ outcome: 'failed' as const })

export const settleRefundedByRef = vi.fn().mockResolvedValue({ settled: true })

export const findPaymentEntityByRef = vi.fn().mockResolvedValue(null)

export const retryOrphanRefunds = vi.fn().mockResolvedValue({ attempted: 0, refunded: 0, failed: 0 })

export const listStaleAttempts = vi.fn().mockResolvedValue([])

export const reconcileAttempt = vi.fn().mockResolvedValue({ action: 'none' })
