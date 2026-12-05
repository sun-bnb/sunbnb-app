/**
 * Stripe Billing customer-balance credit (track 035, P4). SERVER-ONLY.
 *
 * Mollie cannot reverse an application fee, so on a FULL refund of a guest-fee payment the venue's
 * Mollie balance pays the guest the fee and Sunbnb owes the venue that amount back. We settle it
 * as a credit on the venue's subscription customer (applied to the next subscription invoice):
 * a NEGATIVE customer-balance transaction. This is the only place the Stripe SDK is called for it.
 */
import type Stripe from 'stripe'
import { getStripeClient } from './client'
import { toCents } from '../payment-math'

/** The one SDK surface used, so a unit test can pass a stub instead of the real client. */
export type BalanceClient = Pick<Stripe, 'customers'>

export interface CustomerCreditInput {
  /** `Subscription.stripeCustomerId`. */
  customerId: string
  /** Positive EUR amount owed to the venue. */
  amount: number
  /** One credit per refund: Stripe returns the first result for a repeated key. */
  idempotencyKey: string
  /** Names the payable, e.g. "Guest service fee refunded: reservation res_1 (tr_x)". */
  description: string
  metadata?: Record<string, string>
}

/** Credit `amount` EUR to the customer's balance. Returns the balance transaction id. */
export async function creditCustomerBalance(
  input: CustomerCreditInput,
  client: BalanceClient = getStripeClient(),
): Promise<string> {
  const cents = toCents(input.amount)
  if (!(cents > 0)) throw new Error('creditCustomerBalance requires a positive amount')
  const tx = await client.customers.createBalanceTransaction(
    input.customerId,
    {
      amount: -cents, // negative = credit to the customer
      currency: 'eur',
      description: input.description,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
    { idempotencyKey: input.idempotencyKey },
  )
  return tx.id
}
