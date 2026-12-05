import { vi } from 'vitest'

export const fetchProviderPayment = vi.fn().mockResolvedValue({ state: 'pending', amount: null })
export const closeProviderCheckout = vi.fn().mockResolvedValue('canceled')
