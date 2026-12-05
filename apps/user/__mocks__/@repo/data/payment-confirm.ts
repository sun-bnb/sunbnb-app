import { vi } from 'vitest'

// Guarded confirm / fail path (track 036). Default: every call succeeds and performs its effect.
export const confirmPaidByRef = vi.fn().mockResolvedValue({ outcome: 'confirmed' })
export const failPaymentByRef = vi.fn().mockResolvedValue({ outcome: 'failed' })
export const settleRefundedByRef = vi.fn().mockResolvedValue({ settled: true })
export const findPaymentEntityByRef = vi.fn().mockResolvedValue(null)
export const listStaleAttempts = vi.fn().mockResolvedValue([])
export const reconcileAttempt = vi.fn().mockResolvedValue({ action: 'pending' })
export const retryOrphanRefunds = vi.fn().mockResolvedValue({ attempted: 0, refunded: 0, failed: 0 })
export const ORPHAN_REFUND_LEASE_MS = 2 * 60 * 1000
