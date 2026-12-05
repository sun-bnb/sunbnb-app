import { vi } from 'vitest'

// PaymentAttempt ledger (track 036). Default: every claim is won by this caller.
export const ATTEMPT_CREATING = 'creating'
export const ATTEMPT_OPEN = 'open'
export const ATTEMPT_PAID = 'paid'
export const ATTEMPT_FAILED = 'failed'
export const ATTEMPT_ABANDONED = 'abandoned'
export const ATTEMPT_SUPERSEDED = 'superseded'
export const ATTEMPT_ORPHAN_PAID = 'orphan_paid'
export const ATTEMPT_ORPHAN_REFUNDED = 'orphan_refunded'

export const claimAttempt = vi.fn().mockResolvedValue({ status: 'claimed', attempt: { id: 'attempt-1' } })
export const attachRef = vi.fn().mockResolvedValue({ id: 'attempt-1' })
export const releaseAttempt = vi.fn().mockResolvedValue(undefined)
export const closeAttemptByRef = vi.fn().mockResolvedValue(true)
export const closeActiveAttempt = vi.fn().mockResolvedValue(undefined)
export const markAttemptPaid = vi.fn().mockResolvedValue(true)
export const findAttemptByRef = vi.fn().mockResolvedValue(null)
export const findActiveAttempt = vi.fn().mockResolvedValue(null)
export const waitForAttempt = vi.fn().mockResolvedValue(null)
export const isAttemptLive = vi.fn().mockResolvedValue(false)
export const rentalGroupAnchor = vi.fn((ids: string[]) => [...ids].sort()[0])
