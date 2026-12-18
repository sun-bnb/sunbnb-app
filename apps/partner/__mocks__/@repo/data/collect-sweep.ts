import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/collect-sweep (the collect-rollback driver + sweep).
 * The real module drives the reservation machine and Prisma; unit tests stub it.
 * Defaults: a rollback undoes a fresh card walk-in (row deleted); the sweep finds nothing.
 */
export const rollbackCollectWalkIn = vi.fn().mockResolvedValue({ status: 'rolled-back', rollback: 'deleted' })

export const sweepCollectRollbacks = vi.fn().mockResolvedValue({
  checked: 0, rolledBack: 0, confirmed: 0, processing: 0, unsettled: 0, gone: 0, errors: 0,
})
