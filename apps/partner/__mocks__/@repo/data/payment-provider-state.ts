import { vi } from 'vitest'

/**
 * Unit-test mock for @repo/data/payment-provider-state (track 036).
 *
 * The real module asks Mollie / Stripe / Viva for a payment's state. Default: still pending
 * (so an "already refunded at the provider" test must say so explicitly).
 */
export const fetchProviderPayment = vi.fn().mockResolvedValue({ state: 'pending' as const, amount: null })

export const closeProviderCheckout = vi.fn().mockResolvedValue('canceled' as const)
