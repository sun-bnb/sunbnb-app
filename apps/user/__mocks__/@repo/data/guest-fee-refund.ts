import { vi } from 'vitest'

/** Unit-test mock for @repo/data/guest-fee-refund (track 035): the settlement reads/writes invoices. */
export const settleGuestFeeRefund = vi.fn().mockResolvedValue({ status: 'settled' })
export const findGuestFeePayable = vi.fn().mockResolvedValue(null)
