import type { Page } from '@playwright/test'
import { psql } from '../db'
import { expectedProcessingPassThrough } from '../invariants'
import { capabilities, e2eMode, vivaIncluded, VIVA_PARKED_REASON } from '../env'
import {
  PROVIDER_PARTNER_STATE_SQL,
  isProviderPartner,
  providerPartnerStateOf,
  type PartnerKind,
} from '../seed'
import {
  MOLLIE_REF,
  deliverMollieWebhook,
  mollieCancel,
  mollieDeclineAndStay,
  mollieOrphanRefunded,
  molliePay,
  onMollieCheckout,
  openMollieCheckout,
  refOfMollieCheckoutUrl,
  tryMolliePay,
} from './mollie'
import { molliePayment } from './mollie-api'
import {
  STRIPE_REF,
  deliverStripeEvent,
  onStripeCheckout,
  openStripeCheckout,
  refOfStripeCheckoutUrl,
  stripeDeclineAndStay,
  stripeExpire,
  stripeOrphanRefunded,
  stripePay,
  tryStripePay,
} from './stripe'
import { stripeCheckout } from './stripe-api'
import {
  VIVA_EVENT,
  VIVA_REF,
  deliverWebhook,
  onStubCheckout,
  openStubCheckout,
  orderCodeOf,
  providerRefunded,
  stubFail,
  stubPay,
  tryStubPay,
} from './viva'

// One driver per online rail, so a spec is written ONCE and takes the rail (track 036 P1/P3):
// the happy paths under tests/online/ (run by the thin files in tests/<rail>/) and the failure
// tests under tests/failures/ (which loop over `RAILS`).
//
//   viva    the in-repo Viva Smart Checkout STUB (no provider behind it)
//   mollie  the REAL Mollie test mode, on the persistent Mollie e2e partner
//   stripe  the REAL Stripe test mode (Checkout, direct charges), on the persistent Stripe partner
//
// `ref` is always the product's `paymentRef` (`vso_…`, `tr_…`, `stripe_cs_…`): the driver maps it
// to whatever the provider keys on.

export type Rail = 'viva' | 'mollie' | 'stripe'
export const ALL_RAILS: readonly Rail[] = ['viva', 'mollie', 'stripe']

export interface HostedCheckout {
  /** The product's ref for this provider payment. */
  paymentRef: string
  /** What the provider charges (the amount on the hosted page), in EUR. */
  amount: number
  /**
   * The platform's cut the PROVIDER holds on this payment, in EUR, where the provider can be
   * asked (Mollie `applicationFee`); undefined where it cannot (the Viva stub).
   */
  platformFee?: number
}

/** The body of a checkout create, whatever route the rail uses for it. */
export type CreateBody =
  | { kind: 'reservation'; reservationId: string; anonId: string }
  | { kind: 'order'; orderId: string; anonId: string }
  | { kind: 'rental'; rentalBookingIds: string[]; anonId: string }
  | { kind: 'tab'; tabId: string }
  | { kind: 'table-deposit'; tableReservationId: string; anonId: string }

/** What the provider itself says about a payment (a direct API read). */
export interface ProviderRead {
  state: 'open' | 'paid' | 'failed'
  /** What the provider charged, in EUR. */
  amount: number
  /** The whole amount is refunded (or on its way back). */
  refunded: boolean
  /**
   * The platform's cut the provider holds on the payment, in EUR, WITHOUT any processing
   * pass-through (= the guest fee). Present where the provider can be asked once the payment
   * exists (Stripe: `application_fee_amount`, readable only after the guest paid).
   */
  platformFee?: number
}

export interface RailDriver {
  rail: Rail
  /** For test titles: "Viva", "Mollie". */
  label: string
  /** `seedSite({ provider })` / `PARTNERS[...]` key. */
  partner: PartnerKind
  refPattern: RegExp
  refPrefix: string
  /**
   * What the 15-minute cleanup does with a checkout the guest walked away from while the provider
   * still shows it OPEN. `false` (Viva): the booking is deleted at once — the provider offers no
   * close, the payment attempt remembers the ref and a late payment is refunded. `true` (Mollie):
   * a hosted payment cannot be canceled through the API (`isCancelable: false`), so the cleanup
   * SKIPS the booking while Mollie says `open` and reaps it once the payment is dead (Mollie
   * expires a hosted payment 15 minutes after it was created).
   */
  openCheckoutSurvivesCleanup: boolean
  /**
   * `false` = the `failures` project does not loop over this rail yet (its failure / recovery
   * specs on this rail are a later phase — track 036 P1c part 2). Happy paths and the reader
   * self-test run regardless.
   */
  inFailureSpecs: boolean
  /** What `fail` is on this rail, for test titles: "declined at the provider", "canceled on the hosted page". */
  failLabel: string
  /** `POST` target + JSON body of a checkout create for this rail, as the product's client sends it. */
  createRequest(body: CreateBody, redirectUrl: string): { path: string; data: Record<string, unknown> }
  /** The ref inside a `checkoutUrl` returned by a checkout create. */
  refOfCheckoutUrl(checkoutUrl: string): string
  /** The browser was sent to the hosted page: read the payment. */
  onCheckout(page: Page): Promise<HostedCheckout>
  /** Open the hosted page of a payment (again). */
  open(page: Page, ref: string): Promise<void>
  /** Guest pays on the open hosted page. `returns: false` = the browser never comes back. */
  pay(page: Page, opts?: { returns?: boolean }): Promise<void>
  /**
   * The payment ends WITHOUT money on the open hosted page — the rail's final non-paid outcome a
   * guest can produce (Viva stub: "Fail"; Mollie: backing out = `canceled`). The product treats
   * failed / canceled / expired alike.
   */
  fail(page: Page, opts?: { returns?: boolean }): Promise<void>
  /**
   * Where the hosted page keeps a declined attempt retryable (Mollie): the attempt is declined,
   * the guest stays on the hosted page and the SAME payment is still open. Absent where a
   * decline is final (the Viva stub).
   */
  declineAndStay?(page: Page): Promise<void>
  /**
   * Guest tries to pay on the open hosted page and never comes back. `false` = the provider no
   * longer lets this payment be paid (the product closed it). `true` = the provider says PAID.
   */
  tryPay(page: Page): Promise<boolean>
  /**
   * Deliver the provider's event for this payment to the product's webhook; HTTP statuses. Every
   * webhook re-fetches the payment, so the provider's real state decides what happens — on Mollie
   * (one webhook for everything) `event` is only a label.
   */
  deliver(
    ref: string,
    event: 'paid' | 'failed' | 'refunded',
    opts?: { times?: number; concurrent?: boolean },
  ): Promise<number[]>
  /**
   * Does the provider report the payment REFUNDED? Only for a ref NO payable holds any more
   * (an orphan) — see providers/viva.ts. `siteId` / `ownerUserId` are where a probe may live.
   */
  orphanRefunded(ref: string, siteId: string, ownerUserId: string): Promise<boolean>
  /**
   * Ask the provider directly. Absent where the provider has no read endpoint (the Viva stub
   * store is inside the app's process): there a spec reads the payable after a reversal event.
   */
  read?(ref: string): Promise<ProviderRead>
}

const VIVA_EVENT_OF = { paid: VIVA_EVENT.paid, failed: VIVA_EVENT.failed, refunded: VIVA_EVENT.reversed } as const

const viva: RailDriver = {
  rail: 'viva',
  label: 'Viva',
  partner: 'viva',
  refPattern: VIVA_REF,
  refPrefix: 'vso_',
  openCheckoutSurvivesCleanup: false,
  inFailureSpecs: true,
  failLabel: 'declined at the provider',
  // The neutral route of the Stripe / Viva rails (apps/user/app/(app)/payment/checkout-endpoint.ts).
  createRequest: (body, redirectUrl) => ({ path: '/api/payment/create', data: { ...body, redirectUrl } }),
  refOfCheckoutUrl(checkoutUrl) {
    const code = /[?&]ref=(\d{10,20})/.exec(checkoutUrl)?.[1]
    if (!code) throw new Error(`not a Viva (stub) checkout URL: ${checkoutUrl}`)
    return `vso_${code}`
  },
  async onCheckout(page) {
    const c = await onStubCheckout(page)
    return { paymentRef: c.paymentRef, amount: c.amount }
  },
  open: (page, ref) => openStubCheckout(page, orderCodeOf(ref)),
  pay: (page, opts) => stubPay(page, opts),
  fail: (page, opts) => stubFail(page, opts),
  tryPay: (page) => tryStubPay(page),
  deliver: (ref, event, opts) => deliverWebhook(orderCodeOf(ref), VIVA_EVENT_OF[event], opts),
  orphanRefunded: (ref, siteId, ownerUserId) => providerRefunded(orderCodeOf(ref), siteId, ownerUserId),
}

// Mollie keeps its dedicated create routes (`usesLegacyMollieEndpoint`); each answers
// `{ checkoutUrl, paymentId }`.
const mollie: RailDriver = {
  rail: 'mollie',
  label: 'Mollie',
  partner: 'mollie',
  refPattern: MOLLIE_REF,
  refPrefix: 'tr_',
  openCheckoutSurvivesCleanup: true,
  inFailureSpecs: true,
  failLabel: 'canceled on the hosted page',
  createRequest(body, redirectUrl) {
    switch (body.kind) {
      case 'reservation':
        return {
          path: '/api/payment/mollie/create-payment',
          data: { reservationId: body.reservationId, anonId: body.anonId, redirectUrl },
        }
      case 'order':
        return {
          path: '/api/order-payment/mollie/create-payment',
          data: { orderId: body.orderId, anonId: body.anonId, redirectUrl },
        }
      case 'rental':
        return {
          path: '/api/payment/mollie/create-rental-payment',
          data: { rentalBookingIds: body.rentalBookingIds, anonId: body.anonId, redirectUrl },
        }
      case 'tab':
        return { path: '/api/tab-payment/mollie/create-payment', data: { tabId: body.tabId, redirectUrl } }
      case 'table-deposit':
        return {
          path: `/api/table-reservations/${body.tableReservationId}/deposit/mollie`,
          data: { anonId: body.anonId, redirectUrl },
        }
    }
  },
  refOfCheckoutUrl: refOfMollieCheckoutUrl,
  async onCheckout(page) {
    const c = await onMollieCheckout(page)
    return { paymentRef: c.paymentRef, amount: c.amount, platformFee: c.applicationFee }
  },
  async open(page, ref) {
    await openMollieCheckout(page, ref)
  },
  pay: (page, opts) => molliePay(page, opts),
  fail: (page, opts) => mollieCancel(page, opts),
  declineAndStay: (page) => mollieDeclineAndStay(page),
  tryPay: (page) => tryMolliePay(page),
  deliver: (ref, _event, opts) => deliverMollieWebhook(ref, opts),
  orphanRefunded: (ref) => mollieOrphanRefunded(ref),
  async read(ref) {
    const p = await molliePayment(ref)
    const state = p.status === 'paid' ? 'paid' : p.status === 'open' || p.status === 'pending' ? 'open' : 'failed'
    return { state, amount: p.amount, refunded: p.refunded }
  },
}

// Stripe takes the neutral create route like the Viva stub. The product expires an abandoned
// session (`expireCheckoutSession`), so — like Viva — the cleanup deletes the booking at once.
const stripe: RailDriver = {
  rail: 'stripe',
  label: 'Stripe',
  partner: 'stripe',
  refPattern: STRIPE_REF,
  refPrefix: 'stripe_cs_',
  openCheckoutSurvivesCleanup: false,
  inFailureSpecs: true,
  failLabel: 'expired at Stripe',
  createRequest: (body, redirectUrl) => ({ path: '/api/payment/create', data: { ...body, redirectUrl } }),
  refOfCheckoutUrl: refOfStripeCheckoutUrl,
  onCheckout: (page) => onStripeCheckout(page),
  open: (page, ref) => openStripeCheckout(page, ref),
  pay: (page, opts) => stripePay(page, opts),
  fail: (page, opts) => stripeExpire(page, opts),
  declineAndStay: (page) => stripeDeclineAndStay(page),
  tryPay: (page) => tryStripePay(page),
  deliver: (ref, event, opts) => deliverStripeEvent(ref, event, opts),
  orphanRefunded: (ref) => stripeOrphanRefunded(ref),
  async read(ref) {
    const s = await stripeCheckout(ref)
    return {
      state: s.state === 'expired' ? 'failed' : s.state,
      amount: s.amount,
      refunded: s.refunded,
      // application_fee_amount = the guest fee + the processing pass-through the venue is billed.
      ...(s.paymentIntentId
        ? { platformFee: Math.round((s.applicationFee - expectedProcessingPassThrough(ref, s.amount)) * 100) / 100 }
        : {}),
    }
  },
}

const DRIVERS: Record<Rail, RailDriver> = { viva, mollie, stripe }

export function railDriver(rail: Rail): RailDriver {
  return DRIVERS[rail]
}

// ─── Which rails can run here ────────────────────────────────────────────────

export interface RailReadiness {
  ready: boolean
  /** One line for `test.skip` (empty when ready). */
  reason: string
}

/**
 * Can this rail run on this machine? `viva` (the stub) is parked and runs only with `E2E_VIVA=1`
 * (support/env.ts `vivaIncluded`). A real-provider rail needs its
 * persistent partner connected in the dev database (`e2e/scripts/setup-provider-partners.mjs`).
 * SYNCHRONOUS on purpose: spec files decide their tests while they are being collected, in the
 * runner AND in every worker, and both must get the same answer — so this is a plain `psql` read
 * of booleans, cached in the environment the workers inherit. `E2E_RAILS=viva` (comma-separated)
 * restricts a run to the named rails.
 */
export function railReadiness(rail: Rail): RailReadiness {
  const only = process.env.E2E_RAILS?.split(',').map((r) => r.trim()).filter(Boolean)
  if (only?.length && !only.includes(rail)) return { ready: false, reason: `E2E_RAILS=${process.env.E2E_RAILS} leaves ${rail} out` }
  if (rail === 'viva' && !vivaIncluded()) return { ready: false, reason: VIVA_PARKED_REASON }
  if (rail === 'viva' && !capabilities().stubAvailable) {
    return { ready: false, reason: 'the Viva checkout stub is not available on the test environment (VIVA_MODE there is unknown; the stub store is per app process)' }
  }
  const partner = DRIVERS[rail].partner
  if (!isProviderPartner(partner)) return { ready: true, reason: '' }
  const cacheKey = `E2E_RAIL_READINESS_${rail.toUpperCase()}`
  const cached = process.env[cacheKey]
  if (cached !== undefined) return cached === '' ? { ready: true, reason: '' } : { ready: false, reason: cached }
  let state: RailReadiness
  try {
    state = providerPartnerStateOf(partner, psql(PROVIDER_PARTNER_STATE_SQL(partner)))
  } catch (err) {
    state = { ready: false, reason: `the dev database could not be asked about the ${rail} e2e partner: ${(err as Error).message.split('\n')[0]}` }
  }
  process.env[cacheKey] = state.reason
  return state
}

/**
 * The rails the `failures` project (and anything else that loops) runs on: the stub always, a
 * real provider only when its prerequisite holds — the suite stays green without the partners.
 */
export const RAILS: Rail[] =
  e2eMode() === 'live' ? ALL_RAILS.filter((rail) => DRIVERS[rail].inFailureSpecs && railReadiness(rail).ready) : ['viva']

/** Every rail that can run here (the `failures` self-test of the provider readers covers them all). */
export const READY_RAILS: Rail[] =
  e2eMode() === 'live' ? ALL_RAILS.filter((rail) => railReadiness(rail).ready) : ['viva']
