import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/guest-charge (track 035). The real module reads the DB and
 * reserves cap headroom. Default: a EUR 0.49 fee on a EUR 10 venue amount; override per test.
 */
const charge = { venueAmount: 10, fee: 0.49, guestTotal: 10.49, serviceCode: 'food-and-beverage' as const }

export const guestChargeForReservation = vi.fn().mockResolvedValue({ ...charge, serviceCode: 'sunbed-rental' })
export const guestChargeForRental = vi.fn().mockResolvedValue({ ...charge, serviceCode: 'equipment-rental' })
export const guestChargeForOrder = vi.fn().mockResolvedValue(charge)
export const guestChargeForTab = vi.fn().mockResolvedValue(charge)
export const guestFeeForSite = vi.fn().mockResolvedValue({ fee: 0.49, guestTotal: 10.49 })
export const guestFeeForRestaurant = vi.fn().mockResolvedValue({ fee: 0.49, guestTotal: 10.49 })
export const markOrderCheckoutStarted = vi.fn().mockResolvedValue(undefined)
export const markTabCheckoutStarted = vi.fn().mockResolvedValue(undefined)
