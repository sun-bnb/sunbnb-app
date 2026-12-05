import { vi } from 'vitest'

/** Unit-test mock for @repo/data/rental-payment: the real module calls Mollie over the network. */
export const createRentalBookingMolliePayment = vi.fn().mockResolvedValue({
  status: 'ok' as const,
  checkoutUrl: 'https://checkout.mollie.test/pay/tr_test',
  paymentId: 'tr_test',
})
