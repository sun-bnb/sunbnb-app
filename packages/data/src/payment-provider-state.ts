/**
 * Provider-neutral "what does the provider say about this payment" + "close this checkout"
 * (track 036 M2 / M5). Keyed by the REF and the owning `PartnerAccount.userId` — exactly what a
 * `PaymentAttempt` row holds — so cleanup, reconcile and the orphan-refund path can ask the
 * provider about a payment whose payable no longer exists.
 *
 * `fetchProviderPayment` THROWS on a provider/lookup error (callers treat that as "unknown, do not
 * act"). `closeProviderCheckout` never throws.
 *
 * Amounts: `amount` is the total the provider says it collected/will collect, in euros, or `null`
 * when it cannot be read cheaply (card-present sessions, a not-yet-paid Viva order). `null` means
 * "not checked" to `confirmPaidByRef`, never "mismatch". SERVER-ONLY.
 */
import { getValidMollieToken } from './mollie-tokens'
import { isTestMode } from './env'
import {
  isStripeCheckoutRef,
  orderCodeFromVivaCheckoutRef,
  providerFromRef,
  stripeIdFromRef,
  type PaymentState,
} from './payment-refs'
import { stripeAdapter } from './payment-providers/stripe-adapter'
import { vivaAdapter } from './payment-providers/viva-adapter'
import { stripeAccountForPartner } from './payment-providers/stripe-account'
import { getVivaClient, getVivaCheckoutClient, sessionFromVivaRef } from './viva'

const MOLLIE_API_BASE = 'https://api.mollie.com/v2'

export interface ProviderPayment {
  state: PaymentState
  /** Euros the provider reports for the payment; null = not available. */
  amount: number | null
}

export type CloseCheckoutResult =
  /** The checkout is closed (or was already dead): it can no longer be paid. */
  | 'canceled'
  /** The payment was already paid when we tried to close it. */
  | 'paid'
  /** The provider offers no way to close it (Viva online, terminals): leave it, a late payment is refunded. */
  | 'unsupported'
  /** Could not tell: do not assume it is closed. */
  | 'error'

const MOLLIE_FAILED = ['canceled', 'expired', 'failed']

async function mollieGet(ref: string, partnerAccountId: string): Promise<{ status: string; amount: number | null; refunded: boolean }> {
  const token = await getValidMollieToken(partnerAccountId)
  const res = await fetch(
    `${MOLLIE_API_BASE}/payments/${encodeURIComponent(ref)}${isTestMode() ? '?testmode=true' : ''}`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!res.ok) throw new Error(`Mollie payment lookup failed (${res.status})`)
  const p = await res.json()
  const value = Number(p?.amount?.value)
  const refundedValue = Number(p?.amountRefunded?.value ?? 0)
  return {
    status: String(p?.status ?? 'unknown'),
    amount: Number.isFinite(value) ? value : null,
    refunded: Number.isFinite(value) && refundedValue > 0 && refundedValue >= value,
  }
}

async function stripeAccountOrThrow(partnerAccountId: string | null | undefined): Promise<string> {
  if (!partnerAccountId) throw new Error('No partner account for a Stripe payment')
  const account = await stripeAccountForPartner(partnerAccountId)
  if (!account) throw new Error('Partner has not connected Stripe')
  return account
}

/** Provider state (+ amount when cheap) of one payment. Throws on any lookup error. */
export async function fetchProviderPayment(
  ref: string,
  partnerAccountId: string | null | undefined,
): Promise<ProviderPayment> {
  switch (providerFromRef(ref)) {
    case 'demo':
      return { state: 'paid', amount: null }
    case 'mollie': {
      if (!partnerAccountId) throw new Error('No partner account for a Mollie payment')
      const p = await mollieGet(ref, partnerAccountId)
      const state: PaymentState = p.refunded
        ? 'refunded'
        : p.status === 'paid'
          ? 'paid'
          : MOLLIE_FAILED.includes(p.status)
            ? 'failed'
            : 'pending'
      return { state, amount: p.amount }
    }
    case 'stripe':
    case 'stripe-terminal': {
      const account = await stripeAccountOrThrow(partnerAccountId)
      const acct = { partnerAccountId: partnerAccountId!, stripeConnectAccountId: account }
      const state = await stripeAdapter.fetchState(ref, acct)
      let amount: number | null = null
      if (state === 'paid' || state === 'refunded') {
        try {
          const { getStripeConnectClient } = await import('./stripe')
          const id = stripeIdFromRef(ref)
          const cents = isStripeCheckoutRef(ref)
            ? (await getStripeConnectClient().checkout.sessions.retrieve(id, undefined, { stripeAccount: account })).amount_total
            : (await getStripeConnectClient().paymentIntents.retrieve(id, undefined, { stripeAccount: account })).amount
          amount = typeof cents === 'number' ? cents / 100 : null
        } catch (err) {
          console.error('[provider-state] could not read the Stripe amount:', err)
        }
      }
      return { state, amount }
    }
    case 'viva': {
      const state = await vivaAdapter.fetchState(ref, { partnerAccountId: partnerAccountId ?? '' })
      let amount: number | null = null
      if (state === 'paid' || state === 'refunded') {
        try {
          const client = getVivaCheckoutClient()
          const order = await client.getOrder(orderCodeFromVivaCheckoutRef(ref))
          if (order.transactionId) {
            const tx = await client.getTransaction(order.transactionId)
            amount = tx.amountCents === null ? null : tx.amountCents / 100
          }
        } catch (err) {
          console.error('[provider-state] could not read the Viva amount:', err)
        }
      }
      return { state, amount }
    }
    case 'viva-terminal': {
      const session = await getVivaClient().getSession(sessionFromVivaRef(ref))
      const state: PaymentState =
        session.state === 'approved' ? 'paid' : session.state === 'declined' || session.state === 'aborted' ? 'failed' : 'pending'
      return { state, amount: typeof session.amount === 'number' ? session.amount / 100 : null }
    }
    default:
      throw new Error(`Unknown payment provider for ref: ${ref}`)
  }
}

/**
 * Best-effort: stop a still-open hosted checkout from being paid after we give up on it. Mollie:
 * DELETE (only while cancelable); Stripe: expire the session; Viva online / terminals: no way.
 * Never throws.
 */
export async function closeProviderCheckout(
  ref: string,
  partnerAccountId: string | null | undefined,
): Promise<CloseCheckoutResult> {
  try {
    switch (providerFromRef(ref)) {
      case 'demo':
        return 'canceled'
      case 'mollie': {
        if (!partnerAccountId) return 'error'
        const before = await mollieGet(ref, partnerAccountId)
        if (before.status === 'paid') return 'paid'
        if (MOLLIE_FAILED.includes(before.status)) return 'canceled'
        const token = await getValidMollieToken(partnerAccountId)
        const del = await fetch(
          `${MOLLIE_API_BASE}/payments/${encodeURIComponent(ref)}${isTestMode() ? '?testmode=true' : ''}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
        )
        if (del.ok) return 'canceled'
        // 422: no longer cancelable. Paid/authorized meanwhile, or simply not cancelable (card
        // payments that already started) — look again before claiming anything.
        const after = await mollieGet(ref, partnerAccountId)
        if (after.status === 'paid') return 'paid'
        if (MOLLIE_FAILED.includes(after.status)) return 'canceled'
        return 'error'
      }
      case 'stripe': {
        const account = await stripeAccountOrThrow(partnerAccountId)
        const outcome = await stripeAdapter.cancel!(ref, { partnerAccountId: partnerAccountId!, stripeConnectAccountId: account })
        return outcome
      }
      case 'viva':
      case 'viva-terminal':
      case 'stripe-terminal':
        return 'unsupported'
      default:
        return 'error'
    }
  } catch (err) {
    console.error('[provider-state] could not close the checkout:', err)
    return 'error'
  }
}
