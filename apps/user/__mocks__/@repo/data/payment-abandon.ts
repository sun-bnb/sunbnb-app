import { vi } from 'vitest'

// Default: nothing to protect — every payable is `deletable`.
const deletable = async (_kindOrIds: unknown, ids?: string[]) => {
  const list = (Array.isArray(_kindOrIds) ? _kindOrIds : ids) as string[]
  return Object.fromEntries(list.map((id) => [id, { verdict: 'deletable' }]))
}
export const abandonCheckout = vi.fn(deletable)
export const abandonDepositCheckout = vi.fn(deletable)
