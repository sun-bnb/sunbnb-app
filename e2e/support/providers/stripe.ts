import type { Page } from '@playwright/test'
import { expect, request as playwrightRequest } from '@playwright/test'
import { USER_APP, overlay } from '../env'
import { holdersOf } from './mollie'
import {
  STRIPE_CHECKOUT_REF,
  STRIPE_SESSION_ID,
  expireStripeCheckout,
  signedStripeEvent,
  stripeAccountId,
  stripeCheckout,
  stripeClient,
  waitForStripeState,
} from './stripe-api'

// Driver for the REAL Stripe TEST-MODE Checkout page (track 036 P1c). Consumer payments are
// direct charges on the e2e partner's connected account (Checkout Sessions, `stripe_cs_…` refs);
// the platform's `application_fee_amount` = the guest fee + a processing pass-through estimate.
//
// EVERY Stripe selector and URL shape lives in this file. What the hosted page looks like
// (observed 2026-12-06, locale en-US, Chromium):
//
//   - URL `https://checkout.stripe.com/g/pay/<cs_test_…>#<fragment>` (`/c/pay/…` for a session
//     whose `url` was read from the API); the session id is in the path, so the ref can be read
//     off the URL. A "Sandbox" badge marks test mode.
//   - Left column (main frame): a "Back to <business>" LINK (href = the session's `cancel_url`),
//     the amount `€10.49`, one `<li>` per line item (`€10.00`, `Sunbnb service fee €0.49`).
//   - Right column: ONE iframe, title "Secure embedded form frame", holds the whole form. Inside:
//     express buttons (Apple Pay / "Pay securely with Link" / Klarna / Amazon Pay), `Email`
//     textbox, payment-method radios (Card, Klarna, EPS, Revolut Pay, More), and — once Card is
//     the method — textboxes "Card number", "Expiration (MM/YY)", "Security code", "Name on
//     card", a Country combobox (default Austria; no postal code), an unchecked "Save my
//     information for faster checkout" checkbox and the button named exactly "Pay" (the express
//     "Pay securely with Link" button also starts with "Pay" — match `exact`). Card is already
//     expanded for a fresh session; the Link prompt does not appear for a fresh e2e email.
//   - 4242 4242 4242 4242 → the session turns `complete` / `paid` within ~2 s and the page
//     NAVIGATES (client side, not an HTTP redirect) to `success_url`.
//   - 4000 0000 0000 0002 → inline error "Your card was declined. Try another payment method or
//     card." under the card number; the session STAYS `open` and can be paid by another card.
//   - There is no way to cancel on the page itself: the "Back to …" link goes to `cancel_url`
//     and leaves the session OPEN (payable until it expires). The product closes an abandoned
//     checkout with `sessions.expire`; the test makes the final non-paid state the same way.
//
//   - Because the return is a plain navigation to the product, "the guest never comes back" is a
//     `page.route` on the product's origin answered with a blank page.
//   - Webhooks: Stripe cannot reach `local.sunbnb.app`, so the TEST delivers them: a Connect event
//     (with `account`) signed with the dummy `STRIPE_CONNECT_WEBHOOK_SECRET` of the live overlay.
//     The payload is built from the REAL object fetched from Stripe; the handler re-fetches
//     anyway, so only Stripe's real state decides what happens.
//   - Refunds are real API calls in test mode and are visible at once on the charge
//     (`amount_refunded`).

export const STRIPE_REF = STRIPE_CHECKOUT_REF

const CHECKOUT_URL = /^https:\/\/checkout\.stripe\.com\//

/** Test cards (Stripe's documented test numbers; they live in test code only). */
export const TEST_CARD = { pays: '4242424242424242', declined: '4000000000000002', expiry: '1234', cvc: '123' } as const

export interface StripeHostedCheckout {
  paymentRef: string
  /** What Stripe charges the guest, in EUR (from the Stripe API; the page is checked against it). */
  amount: number
}

/** The ref inside a hosted-checkout URL as the create route returns it. */
export function refOfStripeCheckoutUrl(checkoutUrl: string): string {
  const id = STRIPE_SESSION_ID.exec(checkoutUrl)?.[0]
  if (!id) throw new Error(`not a Stripe Checkout URL (…/pay/cs_test_…): ${checkoutUrl}`)
  return `stripe_cs_${id}`
}

// Which payment a page is looking at.
const pagePayment = new WeakMap<Page, string>()

function refOf(page: Page): string {
  const ref = pagePayment.get(page)
  if (!ref) throw new Error('stripe driver: call onStripeCheckout(page) / openStripeCheckout(page, ref) first')
  return ref
}

const form = (page: Page) => page.frameLocator('iframe[title="Secure embedded form frame"]')
const emailBox = (page: Page) => form(page).getByRole('textbox', { name: 'Email' })
const backLink = (page: Page) => page.getByRole('link', { name: /^Back to/ })
const payButton = (page: Page) => form(page).getByRole('button', { name: 'Pay', exact: true })

/** The browser has been sent to Stripe's hosted page: which payment, and what does it charge? */
export async function onStripeCheckout(page: Page, timeout = 45_000): Promise<StripeHostedCheckout> {
  await expect(page, 'the guest is redirected to the Stripe Checkout page').toHaveURL(CHECKOUT_URL, { timeout })
  const ref = refOfStripeCheckoutUrl(page.url())
  await expect(page.getByText('Sandbox', { exact: true }).first(), 'Stripe runs in TEST mode').toBeVisible({ timeout })
  const s = await stripeCheckout(ref)
  expect(s.state, `Stripe session ${ref} is open`).toBe('open')
  await expect(page.getByText(`€${s.amount.toFixed(2)}`).first(), 'the hosted page shows the amount').toBeVisible()
  pagePayment.set(page, ref)
  // The platform's cut cannot be read yet: an OPEN session has no PaymentIntent (Stripe creates it
  // when the guest pays), so `application_fee_amount` is checked after payment — `read().platformFee`.
  return { paymentRef: ref, amount: s.amount }
}

/** Open a payment's hosted page (again): a second tab, a reload, the link from the history. */
export async function openStripeCheckout(page: Page, ref: string): Promise<void> {
  const s = await stripeCheckout(ref)
  await page.goto(s.url ?? `https://checkout.stripe.com/c/pay/${s.id}`)
  pagePayment.set(page, ref)
}

async function enterCard(page: Page, card: string): Promise<void> {
  const f = form(page)
  await expect(emailBox(page), 'the Stripe payment form').toBeVisible({ timeout: 45_000 })
  if (!(await emailBox(page).inputValue())) {
    await emailBox(page).fill(`guest-${Date.now().toString(36)}@e2e.sunbnb.invalid`)
  }
  // A fresh session lists the methods collapsed: choose Card (once; the choice then stays).
  const cardNumber = f.getByRole('textbox', { name: 'Card number' })
  if (!(await cardNumber.isVisible())) await f.getByRole('button', { name: 'Card', exact: true }).click()
  await cardNumber.fill(card)
  await f.getByRole('textbox', { name: /^Expiration/ }).fill(TEST_CARD.expiry)
  await f.getByRole('textbox', { name: 'Security code' }).fill(TEST_CARD.cvc)
  const name = f.getByRole('textbox', { name: 'Name on card' })
  if (await name.isVisible()) await name.fill('E2E Guest')
}

/**
 * Press "Pay" and wait until STRIPE reports `paid`. `returns: true` lets the browser follow the
 * page's navigation back to the product; `returns: false` = the guest never comes back: every
 * navigation to the product's origin is answered with a blank page.
 */
async function payAndWait(page: Page, returns: boolean): Promise<void> {
  const ref = refOf(page)
  let dropped = 0
  const pattern = `${USER_APP}/**`
  await page.unroute(pattern)
  if (!returns) {
    await page.route(pattern, async (route) => {
      if (!route.request().isNavigationRequest()) return route.fallback()
      dropped++
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>e2e</title>the guest never came back' })
    })
  }
  await pressPayUntilPaid(page, ref)
  if (returns) {
    await expect(page, 'Stripe sends the browser back to the product').toHaveURL(new RegExp(`^${USER_APP}/`), {
      timeout: 45_000,
    })
  } else {
    await expect.poll(() => dropped, { message: "Stripe's redirect back was dropped", timeout: 20_000 }).toBeGreaterThan(0)
    await page.unroute(pattern)
    await page.goto('about:blank')
  }
}

/**
 * Press "Pay" and wait for Stripe to say `paid`. Observed (a few runs in ten): the first press
 * is swallowed — the form is filled, nothing happens, no error — probably while the invisible
 * hCaptcha / Link lookup is still loading, so the press is repeated every 12 s (a session can only
 * be paid once, so a repeat cannot double-charge).
 */
async function pressPayUntilPaid(page: Page, ref: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await payButton(page).click({ timeout: 15_000 }).catch(() => undefined) // gone once the page navigates
    try {
      await waitForStripeState(ref, ['paid'], 12_000)
      return
    } catch (err) {
      if (attempt >= 4) throw err
    }
  }
}

/** The guest pays with a card that works. */
export async function stripePay(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  await enterCard(page, TEST_CARD.pays)
  await payAndWait(page, opts.returns ?? true)
}

/**
 * The guest ends the payment WITHOUT money. The hosted page offers no cancel, so: back out through
 * the "Back to …" link (the session stays open) and let the session expire through the API —
 * what the product's own cleanup does — which is Stripe's final non-paid state.
 */
export async function stripeExpire(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  const ref = refOf(page)
  if (opts.returns ?? true) {
    await backLink(page).click()
    await expect(page, 'the back link returns the guest to the product').toHaveURL(new RegExp(`^${USER_APP}/`), {
      timeout: 45_000,
    })
  }
  const s = await expireStripeCheckout(ref)
  expect(s.state, 'the session is expired at Stripe').toBe('expired')
  if (!(opts.returns ?? true)) await page.goto('about:blank')
}

/** A card is DECLINED: the guest stays on the page, the session stays open and payable. */
export async function stripeDeclineAndStay(page: Page): Promise<void> {
  const ref = refOf(page)
  await enterCard(page, TEST_CARD.declined)
  const declined = form(page).getByText(/Your card was declined/)
  for (let attempt = 1; ; attempt++) {
    await payButton(page).click({ timeout: 15_000 })
    try {
      await expect(declined).toBeVisible({ timeout: 12_000 })
      break
    } catch (err) {
      if (attempt >= 4) throw new Error('Stripe never said the card was declined (the Pay press was swallowed 4 times)')
    }
  }
  await expect(page, 'the guest stays on the Stripe page').toHaveURL(CHECKOUT_URL)
  expect((await stripeCheckout(ref)).state, 'a declined attempt leaves the session open').toBe('open')
}

/**
 * The guest tries to pay on the page that is open and never comes back. `false` = Stripe no
 * longer lets this session be paid (the product expired it); `true` = Stripe now says PAID.
 */
export async function tryStripePay(page: Page): Promise<boolean> {
  const ref = refOf(page)
  const before = await stripeCheckout(ref)
  if (before.state === 'paid') return true
  if (before.state === 'expired') return false
  try {
    await stripePay(page, { returns: false })
    return true
  } catch (err) {
    await page.unroute(`${USER_APP}/**`).catch(() => undefined)
    const after = await stripeCheckout(ref)
    if (after.state === 'paid') return true
    if (after.state === 'open') throw err // the page broke, the session is still payable: not an answer
    return false
  }
}

/** POST a signed Connect event for `ref` to the user app's webhook. */
export async function deliverStripeEvent(
  ref: string,
  event: 'paid' | 'failed' | 'refunded',
  opts: { times?: number; concurrent?: boolean } = {},
): Promise<number[]> {
  const secret = overlay().STRIPE_CONNECT_WEBHOOK_SECRET
  if (!secret) throw new Error('e2e/env/live.env does not set STRIPE_CONNECT_WEBHOOK_SECRET')
  const account = await stripeAccountId()
  const s = await stripeCheckout(ref)
  // The REAL objects, as Stripe's events carry them (ids, not expanded children).
  const session = { ...s.session, payment_intent: s.paymentIntentId }
  let type: string
  let object: unknown
  if (event === 'paid') {
    type = 'checkout.session.completed'
    object = session
  } else if (event === 'failed') {
    type = 'checkout.session.expired'
    object = session
  } else {
    if (!s.chargeId) throw new Error(`stripe driver: ${ref} has no charge to refund yet`)
    type = 'charge.refunded'
    object = await stripeClient().charges.retrieve(s.chargeId, undefined, { stripeAccount: account })
  }
  const api = await playwrightRequest.newContext({ baseURL: USER_APP, ignoreHTTPSErrors: true })
  const send = async () => {
    const { payload, header } = signedStripeEvent(secret, type, object, account)
    const res = await api.post('/api/webhooks/stripe-connect', {
      data: payload,
      headers: { 'content-type': 'application/json', 'stripe-signature': header },
      timeout: 60_000,
    })
    return res.status()
  }
  try {
    const times = opts.times ?? 1
    if (opts.concurrent) return await Promise.all(Array.from({ length: times }, send))
    const statuses: number[] = []
    for (let i = 0; i < times; i++) statuses.push(await send())
    return statuses
  } finally {
    await api.dispose()
  }
}

/**
 * Does Stripe report the payment REFUNDED in full? A direct read of the provider, only for a ref
 * NO payable holds any more (an orphan) — same contract as the Mollie / Viva readers.
 */
export async function stripeOrphanRefunded(ref: string): Promise<boolean> {
  if ((await holdersOf(ref)) > 0) {
    throw new Error(`stripeOrphanRefunded: a payable still holds ${ref} — read the provider with RailDriver.read instead`)
  }
  return (await stripeCheckout(ref)).refunded
}
