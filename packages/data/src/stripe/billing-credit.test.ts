import { describe, expect, it, vi } from 'vitest'
import { creditCustomerBalance } from './billing-credit'

function stub() {
  const createBalanceTransaction = vi.fn().mockResolvedValue({ id: 'cbtxn_1' })
  return { client: { customers: { createBalanceTransaction } } as never, createBalanceTransaction }
}

describe('creditCustomerBalance', () => {
  it('creates a NEGATIVE balance transaction (a credit) in cents with the idempotency key', async () => {
    const { client, createBalanceTransaction } = stub()
    const id = await creditCustomerBalance(
      { customerId: 'cus_1', amount: 0.49, idempotencyKey: 'guest-fee-refund:tr_1', description: 'fee for reservation r1' },
      client,
    )
    expect(id).toBe('cbtxn_1')
    expect(createBalanceTransaction).toHaveBeenCalledWith(
      'cus_1',
      { amount: -49, currency: 'eur', description: 'fee for reservation r1' },
      { idempotencyKey: 'guest-fee-refund:tr_1' },
    )
  })

  it('refuses a zero or negative amount', async () => {
    const { client, createBalanceTransaction } = stub()
    await expect(
      creditCustomerBalance({ customerId: 'c', amount: 0, idempotencyKey: 'k', description: 'd' }, client),
    ).rejects.toThrow()
    expect(createBalanceTransaction).not.toHaveBeenCalled()
  })
})
