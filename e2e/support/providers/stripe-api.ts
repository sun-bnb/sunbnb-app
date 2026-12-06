import { readFileSync } from 'fs'
import path from 'path'
import Stripe from 'stripe'
import { REPO_ROOT } from '../env'
import { prisma } from '../prisma'
import { PARTNERS } from '../seed'

// Reading the REAL Stripe test mode (track 036 P1c): what does Stripe say about Checkout session
// `cs_test_…` on the e2e partner's CONNECTED account? Consumer payments are direct charges, so
// every call passes `{ stripeAccount }`. The platform key is `STRIPE_CONNECT_SECRET_KEY` of the
// user app's `.env.local` (a restricted TEST key); anything but `sk_test_` / `rk_test_` is refused
// and the key never leaves this module (errors carry the Stripe error code only).

export const STRIPE_CHECKOUT_REF = /^stripe_cs_cs_test_[A-Za-z0-9]{10,200}$/
export const STRIPE_SESSION_ID = /cs_test_[A-Za-z0-9]{10,200}/

let client: Stripe | null = null

function platformKey(): string {
  let key = process.env.STRIPE_CONNECT_SECRET_KEY ?? ''
  if (!key) {
    for (const app of ['user', 'partner']) {
      let text = ''
      try {
        text = readFileSync(path.join(REPO_ROOT, 'apps', app, '.env.local'), 'utf8')
      } catch {
        continue
      }
      for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/^export\s+/, '')
        if (line.startsWith('STRIPE_CONNECT_SECRET_KEY=')) {
          key = line.slice('STRIPE_CONNECT_SECRET_KEY='.length).trim().replace(/^["']|["']$/g, '')
        }
      }
      if (key) break
    }
  }
  if (!key) throw new Error('STRIPE_CONNECT_SECRET_KEY is not set in apps/user/.env.local')
  if (!/^(sk|rk)_test_/.test(key)) throw new Error('STRIPE_CONNECT_SECRET_KEY is not a TEST key — refusing')
  return key
}

export function stripeClient(): Stripe {
  client ??= new Stripe(platformKey())
  return client
}

let accountId: string | null = null

/** The persistent Stripe e2e partner's connected account (read from its PartnerAccount row). */
export async function stripeAccountId(): Promise<string> {
  if (accountId) return accountId
  const row = await prisma.partnerAccount.findFirst({
    where: { userId: PARTNERS.stripe.userId },
    select: { stripeConnectAccountId: true },
  })
  if (!row?.stripeConnectAccountId) {
    throw new Error('the Stripe e2e partner has no connected account (run e2e/scripts/setup-provider-partners.mjs)')
  }
  accountId = row.stripeConnectAccountId
  return accountId
}

/** The ref is the prefix `stripe_cs_` + Stripe's own id: `stripe_cs_cs_test_…` → `cs_test_…`. */
export function sessionIdOfRef(ref: string): string {
  if (!STRIPE_CHECKOUT_REF.test(ref)) throw new Error(`not a Stripe Checkout paymentRef (stripe_cs_cs_test_…): ${ref}`)
  return ref.slice('stripe_cs_'.length)
}

export type StripeSessionState = 'open' | 'paid' | 'expired'

export interface StripeCheckoutRead {
  id: string
  ref: string
  /** open = payable; paid = complete + paid; expired = closed without money. */
  state: StripeSessionState
  /** What Stripe charges the guest, in EUR (`amount_total`). */
  amount: number
  /** The platform's `application_fee_amount` on the PaymentIntent, in EUR (0 when none / no intent yet). */
  applicationFee: number
  /** The charge's `amount_refunded`, in EUR. */
  amountRefunded: number
  /** The whole charge is refunded. */
  refunded: boolean
  url: string | null
  metadata: Record<string, string>
  paymentIntentId: string | null
  chargeId: string | null
  /** The raw session (payment_intent.latest_charge expanded), the source of signed events. */
  session: Stripe.Checkout.Session
}

/** One Checkout session of the e2e partner's connected account, with its charge. */
export async function stripeCheckout(ref: string): Promise<StripeCheckoutRead> {
  const session = await stripeClient().checkout.sessions.retrieve(
    sessionIdOfRef(ref),
    { expand: ['payment_intent.latest_charge'] },
    { stripeAccount: await stripeAccountId() },
  )
  return shape(session)
}

function shape(session: Stripe.Checkout.Session): StripeCheckoutRead {
  const pi = session.payment_intent && typeof session.payment_intent !== 'string' ? session.payment_intent : null
  const charge = pi?.latest_charge && typeof pi.latest_charge !== 'string' ? pi.latest_charge : null
  const amount = (session.amount_total ?? 0) / 100
  const amountRefunded = (charge?.amount_refunded ?? 0) / 100
  const state: StripeSessionState =
    session.status === 'complete' && session.payment_status === 'paid'
      ? 'paid'
      : session.status === 'expired'
        ? 'expired'
        : 'open'
  return {
    id: session.id,
    ref: `stripe_cs_${session.id}`,
    state,
    amount,
    applicationFee: (pi?.application_fee_amount ?? 0) / 100,
    amountRefunded,
    refunded: amount > 0 && Math.round(amountRefunded * 100) >= Math.round(amount * 100),
    url: session.url ?? null,
    metadata: (session.metadata ?? {}) as Record<string, string>,
    paymentIntentId: pi?.id ?? (typeof session.payment_intent === 'string' ? session.payment_intent : null),
    chargeId: charge?.id ?? null,
    session,
  }
}

/** Expire an open session through the API (the one final non-paid state producible on demand). */
export async function expireStripeCheckout(ref: string): Promise<StripeCheckoutRead> {
  await stripeClient().checkout.sessions.expire(sessionIdOfRef(ref), undefined, {
    stripeAccount: await stripeAccountId(),
  })
  return stripeCheckout(ref)
}

/** Poll Stripe until the session reaches one of `states` (the hosted page resolves asynchronously). */
export async function waitForStripeState(
  ref: string,
  states: StripeSessionState[],
  timeoutMs = 45_000,
): Promise<StripeCheckoutRead> {
  const deadline = Date.now() + timeoutMs
  let last: StripeCheckoutRead
  for (;;) {
    last = await stripeCheckout(ref)
    if (states.includes(last.state)) return last
    if (Date.now() > deadline) {
      throw new Error(`Stripe session ${ref} is "${last.state}" after ${timeoutMs} ms; expected ${states.join(' | ')}`)
    }
    await new Promise((r) => setTimeout(r, 1_000))
  }
}

/** The newest Checkout sessions of the connected account (newest first). */
export async function recentStripeCheckouts(limit = 20): Promise<StripeCheckoutRead[]> {
  const list = await stripeClient().checkout.sessions.list({ limit }, { stripeAccount: await stripeAccountId() })
  return list.data.map(shape)
}

/**
 * Sign a Connect event the way Stripe does, with the secret the live overlay hands the app
 * (`STRIPE_CONNECT_WEBHOOK_SECRET`, a dummy only the tests know). `account` makes it a Connect event.
 */
export function signedStripeEvent(
  secret: string,
  type: string,
  object: unknown,
  account: string,
): { payload: string; header: string } {
  const payload = JSON.stringify({
    id: `evt_e2e_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    object: 'event',
    api_version: '2025-01-01',
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    account,
    type,
    data: { object },
  })
  const header = stripeClient().webhooks.generateTestHeaderString({ payload, secret })
  return { payload, header }
}

export interface StripeIntentRead {
  id: string
  status: Stripe.PaymentIntent.Status
  /** What the intent charges, in EUR. */
  amount: number
  /** The platform's `application_fee_amount`, in EUR (0 when none). */
  applicationFee: number
  currency: string
  /** The intent exists on the e2e partner's connected account (a direct charge). */
  paymentMethodTypes: string[]
}

/** A bare PaymentIntent (Tap to Pay: no Checkout session) of the e2e partner's connected account. */
export async function stripeIntent(paymentIntentId: string): Promise<StripeIntentRead> {
  const pi = await stripeClient().paymentIntents.retrieve(paymentIntentId, undefined, {
    stripeAccount: await stripeAccountId(),
  })
  return {
    id: pi.id,
    status: pi.status,
    amount: pi.amount / 100,
    applicationFee: (pi.application_fee_amount ?? 0) / 100,
    currency: pi.currency,
    paymentMethodTypes: pi.payment_method_types,
  }
}
