/**
 * Unified Payment Provider Abstraction
 *
 * Routes payment operations by paymentRef prefix (vocabulary owned by
 * `@repo/data/payment-refs`):
 *   - "tr_*"      → Mollie Payment
 *   - "pi_demo_*" → Demo (no real provider)

 *   - "vso_*"     → Viva Smart Checkout (online); merchant resolved from the owning entity's partner
 *   - "viva_*"    → Viva card-present (confirmed by the partner floor flow)
 *   - "stripe_cs_*" / "stripe_pi_*" → Stripe Checkout / Tap-to-Pay on the partner's
 *     connected account (direct charges; account resolved from the owning entity)
 *
 * Subscriptions still use Stripe in the partner app, independently of this
 * consumer abstraction.
 */

import { providerFromRef, type PaymentProviderId } from '@repo/data/payment-refs'
import { isStripeCheckoutRef, stripeIdFromRef } from '@repo/data/payment-refs'
import prisma from '@repo/data/PrismaCient'
import { isTestMode } from '@repo/data/env'
import { getMolliePaymentStatus } from './mollie'
import { findPaymentEntity } from './payment-events'

export type PaymentProvider = PaymentProviderId

/**
 * Detect which payment provider a paymentRef belongs to.
 * Returns null for unrecognized formats / cash / empty.
 */
export function detectProvider(paymentRef: string | null): PaymentProvider | null {
  return providerFromRef(paymentRef)
}

/**
 * Resolve the connected Stripe account that owns a Stripe ref, via the entity that
 * stores the ref (site -> partner, or restaurant -> partner for standalone restaurants).
 * Throws when the entity or the partner's Stripe account is missing.
 */
async function resolveStripeAccount(ref: string): Promise<string> {
  const { stripeAccountForSite, stripeAccountForPartner } = await import(
    '@repo/data/payment-providers/stripe-account'
  )
  const entity = await findPaymentEntity(ref)
  if (!entity) throw new Error(`No payment entity found for Stripe ref ${ref}`)
  let account: string | null = null
  if (entity.siteId) {
    account = await stripeAccountForSite(entity.siteId)
  } else if (entity.restaurantId) {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: entity.restaurantId },
      select: { siteId: true, partnerAccountId: true },
    })
    if (restaurant?.siteId) account = await stripeAccountForSite(restaurant.siteId)
    else if (restaurant) account = await stripeAccountForPartner(restaurant.partnerAccountId)
  }
  if (!account) throw new Error(`No connected Stripe account for ref ${ref}`)
  return account
}

async function getStripePaymentStatus(ref: string): Promise<string> {
  const account = await resolveStripeAccount(ref)
  const stripe = await import('@repo/data/stripe')
  const id = stripeIdFromRef(ref)
  const { state } = isStripeCheckoutRef(ref)
    ? await stripe.fetchCheckoutState(id, account)
    : await stripe.fetchPaymentIntentState(id, account)
  // 'refunded' means the money was collected first; the poll treats it as paid.
  return state === 'refunded' ? 'paid' : state
}

interface PartialRefundOpts {
  /** Venue-side item amount (EUR) for a PARTIAL refund; undefined = a full refund (venue + fee). */
  amount?: number
  /** The payable carries a snapshotted guest service fee (D4: a partial refund never returns it). */
  guestFeePayable?: boolean
}

async function refundStripe(ref: string, opts: PartialRefundOpts = {}): Promise<void> {
  const account = await resolveStripeAccount(ref)
  const stripe = await import('@repo/data/stripe')
  const id = stripeIdFromRef(ref)
  let paymentIntentId: string | null = id
  if (isStripeCheckoutRef(ref)) {
    paymentIntentId = (await stripe.fetchCheckoutState(id, account)).paymentIntentId
  }
  if (!paymentIntentId) throw new Error(`No payment intent to refund for ref ${ref}`)
  if (opts.amount === undefined) {
    // Full refund: returns venue amount + guest fee (the application fee is reversed with it).
    await stripe.refundPaymentIntent(paymentIntentId, account)
  } else {
    await stripe.refundPaymentIntent(paymentIntentId, account, Math.round(opts.amount * 100), {
      reverseApplicationFee: !opts.guestFeePayable,
    })
  }
}

/**
 * Resolve the partner's Viva merchant (ProviderAccount) for a vso_ ref via the owning entity
 * (site -> partner, or restaurant -> partner). Throws when the entity/merchant is missing.
 */
async function resolveVivaAccount(ref: string): Promise<{ partnerAccountId: string; vivaMerchantId: string }> {
  const entity = await findPaymentEntity(ref)
  if (!entity) throw new Error(`No payment entity found for Viva ref ${ref}`)
  let partnerAccountId: string | null = null
  if (entity.siteId) {
    const site = await prisma.site.findUnique({ where: { id: entity.siteId }, select: { userId: true } })
    partnerAccountId = site?.userId ?? null
  } else if (entity.restaurantId) {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: entity.restaurantId },
      select: { partnerAccountId: true },
    })
    partnerAccountId = restaurant?.partnerAccountId ?? null
  }
  if (!partnerAccountId) throw new Error(`No partner for Viva ref ${ref}`)
  const pa = await prisma.partnerAccount.findUnique({
    where: { userId: partnerAccountId },
    select: { vivaMerchantId: true },
  })
  if (!pa?.vivaMerchantId) throw new Error(`No connected Viva merchant for ref ${ref}`)
  return { partnerAccountId, vivaMerchantId: pa.vivaMerchantId }
}

async function getVivaPaymentStatus(ref: string): Promise<string> {
  const { getOnlineAdapter } = await import('@repo/data/payment-providers')
  const state = await getOnlineAdapter('viva').fetchState(ref, { partnerAccountId: '' })
  // 'refunded' means the money was collected first; the poll treats it as paid (like Stripe).
  return state === 'refunded' ? 'paid' : state
}

async function refundViva(ref: string, opts: PartialRefundOpts = {}): Promise<void> {
  const account = await resolveVivaAccount(ref)
  const { getOnlineAdapter } = await import('@repo/data/payment-providers')
  if (opts.amount === undefined) {
    await getOnlineAdapter('viva').refund(ref, account)
  } else {
    await getOnlineAdapter('viva').refund(ref, account, opts.amount, { guestFeePayable: opts.guestFeePayable })
  }
}

/**
 * Get the payment status from the correct provider.
 *
 * Mollie statuses: open, canceled, pending, authorized, expired, failed, paid
 */
export async function getPaymentStatus(paymentRef: string): Promise<string> {
  const provider = detectProvider(paymentRef)
  switch (provider) {
    case 'mollie':
      return getMolliePaymentStatus(paymentRef)
    case 'demo':
      return 'succeeded'
    case 'viva-terminal':
      // Card-present is confirmed by the partner floor flow, never by the consumer poll.
      throw new Error('Payment provider viva-terminal is not polled here')
    case 'stripe':
    case 'stripe-terminal':
      return getStripePaymentStatus(paymentRef)
    case 'viva':
      return getVivaPaymentStatus(paymentRef)
    default:
      throw new Error(`Unknown payment provider for ref: ${paymentRef}`)
  }
}

/** Whether a payment has been confirmed/succeeded based on provider status. */
export function isPaymentSucceeded(providerStatus: string): boolean {
  // Mollie: "paid"; demo: "succeeded"
  return providerStatus === 'paid' || providerStatus === 'succeeded'
}

/** Whether a payment has definitively failed (not just pending). */
export function isPaymentFailed(providerStatus: string): boolean {
  return ['canceled', 'expired', 'failed'].includes(providerStatus)
}

/**
 * Issue a refund through the correct provider. `ctx.reservationId` is required
 * for card-present (viva_) refunds, which are resolved per reservation.
 *
 * Track 035 (guest-paid service fee): with no `ctx.amount` this is a FULL refund, which returns
 * everything the guest paid (venue amount + fee) and then settles the fee's books
 * (`settleGuestFeeRefund`: credit note + Mollie venue credit; never throws). With `ctx.amount`
 * (a venue-side item amount) it is a PARTIAL refund: item amount only, the fee is never returned
 * (founder decision D4) and the adapter is told whether the payable carried a guest fee.
 */
export async function issueRefund(
  paymentRef: string,
  ctx?: { reservationId?: string; amount?: number },
): Promise<void> {
  const provider = detectProvider(paymentRef)
  const full = ctx?.amount === undefined
  let opts: PartialRefundOpts = {}
  if (!full) {
    const { findGuestFeePayable } = await import('@repo/data/guest-fee-refund')
    const payable = await findGuestFeePayable(paymentRef)
    opts = { amount: ctx!.amount, guestFeePayable: payable != null }
  }
  switch (provider) {
    case 'mollie': {
      const { getMolliePaymentForRefund } = await import('./mollie')
      const { client, payment } = await getMolliePaymentForRefund(paymentRef)
      // Full: payment.amount IS the guest total (venue + fee). Partial: the item amount only.
      await client.paymentRefunds.create({
        paymentId: paymentRef,
        amount: full ? payment.amount : { value: opts.amount!.toFixed(2), currency: payment.amount.currency },
        // OAuth tokens need testmode outside production, else Mollie: "wrong mode is used".
        ...(isTestMode() && { testmode: true }),
      } as Parameters<typeof client.paymentRefunds.create>[0])
      break
    }
    case 'demo':
      // No-op for demo payments
      break
    case 'viva-terminal': {
      if (!ctx?.reservationId) {
        throw new Error('A reservationId is required to refund a viva-terminal payment')
      }
      const { refundReservationVivaPayment } = await import('@repo/data/reservation-payment')
      const outcome = await refundReservationVivaPayment(ctx.reservationId)
      if (outcome.status === 'error') {
        throw new Error(`Viva refund failed: ${outcome.error}`)
      }
      break
    }
    case 'stripe':
    case 'stripe-terminal':
      await refundStripe(paymentRef, opts)
      break
    case 'viva':
      await refundViva(paymentRef, opts)
      break
    default:
      throw new Error(`Unknown payment provider for ref: ${paymentRef}`)
  }
  // CR-002: give the reversed commission (Stripe, Viva) back to the site's monthly cap. Mollie
  // keeps its application fee, so its refunds count unchanged. Never throws (the money moved).
  const { reverseCapForRefundedPayment } = await import('@repo/data/commission-cap')
  await reverseCapForRefundedPayment(paymentRef)
  // Track 035: a FULL refund returned the guest fee too: credit note + Mollie venue credit.
  if (full) {
    const { settleGuestFeeRefund } = await import('@repo/data/guest-fee-refund')
    await settleGuestFeeRefund(paymentRef, { full: true })
  }
}
