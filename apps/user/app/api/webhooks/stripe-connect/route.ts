/**
 * POST /api/webhooks/stripe-connect (track 028, P3c)
 *
 * Stripe Connect webhook: events from partners' connected accounts (direct charges).
 * The payload is only a trigger — every handled event is RE-FETCHED from Stripe with
 * `event.account` as the `stripeAccount`, and we act on the re-fetched state alone
 * (never the platform account, never the event body).
 *
 * Contract: 503 secret unset · 400 bad signature · 200 ignored/handled · 500 handler
 * error (Stripe retries; the payment-state handlers are idempotent).
 */
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import {
  getStripeConnectClient,
  fetchCheckoutState,
  fetchPaymentIntentState,
} from '@repo/data/stripe'
import {
  isStripeCheckoutRef,
  stripeCheckoutRef,
  stripeIdFromRef,
  stripeTerminalRef,
  type PaymentState,
} from '@repo/data/payment-refs'
import { findAttemptByRef } from '@repo/data/payment-attempt'
import { findPaymentEntity, onPaymentState } from '@/app/api/_lib/payment-events'


/** Euros Stripe says were collected (re-fetched on the connected account); null when unreadable (= not checked). */
async function fetchPaidAmount(stripe: Stripe, ref: string, account: string): Promise<number | null> {
  try {
    const id = stripeIdFromRef(ref)
    const cents = isStripeCheckoutRef(ref)
      ? (await stripe.checkout.sessions.retrieve(id, undefined, { stripeAccount: account })).amount_total
      : (await stripe.paymentIntents.retrieve(id, undefined, { stripeAccount: account })).amount_received
    return typeof cents === 'number' ? cents / 100 : null
  } catch (err) {
    console.error('[Stripe Connect Webhook] could not read the paid amount', err)
    return null
  }
}

export async function POST(request: NextRequest) {
  const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  if (!secret) {
    console.error('[Stripe Connect Webhook] STRIPE_CONNECT_WEBHOOK_SECRET is not set')
    return Response.json({ error: 'Webhook not configured' }, { status: 503 })
  }

  const payload = await request.text()
  const stripe = getStripeConnectClient()
  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(payload, request.headers.get('stripe-signature') ?? '', secret)
  } catch {
    console.warn('[Stripe Connect Webhook] Signature verification failed')
    return Response.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const account = event.account
  if (!account) return Response.json({ received: true, ignored: 'not a connect event' })

  try {
    let ref: string
    let state: PaymentState

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = event.data.object as Stripe.Checkout.Session
        ref = stripeCheckoutRef(session.id)
        const fresh = await fetchCheckoutState(session.id, account)
        state = fresh.state
        break
      }

      case 'payment_intent.succeeded':
      case 'payment_intent.payment_failed':
      case 'payment_intent.canceled': {
        const pi = event.data.object as Stripe.PaymentIntent
        ref = stripeTerminalRef(pi.id)
        // A terminal payment is known by its payable OR (payable deleted) its attempt row.
        // Checkout-created PIs are handled through the session events.
        if (!(await findPaymentEntity(ref)) && !(await findAttemptByRef(ref))) return Response.json({ received: true, ignored: 'not a terminal payment' })
        const fresh = await fetchPaymentIntentState(pi.id, account)
        state = fresh.state
        break
      }

      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge
        const piId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
        if (!piId) return Response.json({ received: true, ignored: 'charge without payment intent' })
        ref = stripeTerminalRef(piId)
        if (!(await findPaymentEntity(ref))) {
          const sessions = await stripe.checkout.sessions.list(
            { payment_intent: piId },
            { stripeAccount: account },
          )
          const sessionId = sessions.data[0]?.id
          if (!sessionId) return Response.json({ received: true, ignored: 'unknown payment' })
          ref = stripeCheckoutRef(sessionId)
        }
        state = 'refunded'
        break
      }

      default:
        return Response.json({ received: true })
    }

    // Expired / failed events are only failures while the re-fetched state says so.
    if (state === 'pending') return Response.json({ received: true })

    // The payable is resolved from the REF inside the guarded handlers and may be gone (a paid
    // event for it is then refunded, a failure for a superseded ref only closes its attempt).
    // For a paid event the amount comes from the re-fetched session / PaymentIntent (G16).
    const providerAmount = state === 'paid' ? await fetchPaidAmount(stripe, ref, account) : null
    await onPaymentState(null, ref, state, { providerAmount })
  } catch (error) {
    console.error(`[Stripe Connect Webhook] Error handling ${event.type}:`, error)
    return Response.json({ error: 'Webhook handler failed' }, { status: 500 })
  }

  return Response.json({ received: true })
}
