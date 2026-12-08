import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/collect (staff QR collect on every online rail).
 *
 * The real module reads the DB, picks the site's provider and calls Mollie / Stripe, so unit tests
 * use this stub. Defaults: start succeeds with a fake checkout URL on Mollie; reverify reports the
 * payment pending; abandon reverts to cash. Override per test with mockResolvedValueOnce.
 */
export const collectProviderForSite = vi.fn().mockResolvedValue('mollie')

export const createCollectCheckout = vi.fn().mockResolvedValue({
  status: 'ok' as const,
  provider: 'mollie',
  checkoutUrl: 'https://checkout.mollie.test/pay/tr_rental_test',
  paymentRef: 'tr_rental_test',
})

export const startRentalCollect = vi.fn().mockResolvedValue({
  status: 'ok' as const,
  amount: 15,
  guestServiceFee: 0,
  guestTotal: 15,
  bookingId: 'rb-1',
  paymentRef: 'tr_rental_test',
  provider: 'mollie',
  checkoutUrl: 'https://checkout.mollie.test/pay/tr_rental_test',
})

export const reverifyCollectingRentalGroup = vi.fn().mockResolvedValue('pending')

export const abandonRentalCollect = vi.fn().mockResolvedValue({ status: 'ok' as const, paymentStatus: 'cash' })
