import type { Page } from '@playwright/test'
import { expect, request as playwrightRequest } from '@playwright/test'
import { USER_APP } from '../env'
import { hydrated } from '../pos'

// Driver for the Viva Smart Checkout STUB (track 036 P1a) — live mode, `VIVA_MODE=stub`,
// `VIVA_STUB_AUTO_PAY=false`:
//
//   - the hosted-page stand-in `/payment/viva/stub?ref=<orderCode>` (user app): shows the order
//     code and the amount the provider would charge, with Pay / Fail buttons. Both run the server
//     action `resolveStubCheckout`, which marks the stub order and redirects to
//     `/api/payment/viva/return?t=stubtx_<orderCode>&s=<orderCode>` (the real Viva success/fail
//     redirect). The return route re-fetches the transaction and confirms only a PAID one; it then
//     302s to the kind's own return page.
//   - the webhook `/api/webhooks/viva`, delivered by the test itself. It is UNSIGNED: the body
//     only names a transaction, the route re-fetches it from the (stub) provider and acts on the
//     re-fetched state — so a webhook for an order the stub has not resolved is a no-op.
//
// The stub order store lives in the USER app's process: nothing on the partner app (:3001) can see
// a `vso_` order, so a partner-side refund of a Viva online payment is not testable on the stub.

export const VIVA_REF = /^vso_\d{10,20}$/

/** Viva event type ids the webhook route handles. */
export const VIVA_EVENT = {
  /** Transaction Payment Created. */
  paid: 1796,
  /** Transaction Reversal Created (refund). */
  reversed: 1797,
  /** Transaction Failed. */
  failed: 1798,
} as const
export type VivaEventId = (typeof VIVA_EVENT)[keyof typeof VIVA_EVENT]

/** The Viva order code inside an entity's `vso_<orderCode>` paymentRef. */
export function orderCodeOf(paymentRef: string | null | undefined): string {
  if (!paymentRef || !VIVA_REF.test(paymentRef)) {
    throw new Error(`not a Viva online paymentRef (vso_<orderCode>): ${paymentRef}`)
  }
  return paymentRef.slice('vso_'.length)
}

/** The stub's transaction id for an order (`getTransaction` maps it back to the order). */
export const stubTransactionId = (orderCode: string) => `stubtx_${orderCode}`

export interface StubCheckout {
  orderCode: string
  paymentRef: string
  /** What the provider charges (the amount shown on the hosted page), in EUR. */
  amount: number
}

const STUB_URL = /\/payment\/viva\/stub\?ref=(\d{10,20})/

/** The browser has been sent to the stub hosted page: read the order and the amount to charge. */
export async function onStubCheckout(page: Page, timeout = 45_000): Promise<StubCheckout> {
  await expect(page, 'the guest is redirected to the Viva (stub) hosted page').toHaveURL(STUB_URL, { timeout })
  const orderCode = STUB_URL.exec(page.url())![1]!
  await expect(page.getByRole('heading', { name: 'Viva checkout (stub)' })).toBeVisible()
  await expect(page.getByText(`Order ${orderCode}`), 'the stub knows the order (same process)').toBeVisible()
  const shown = await page.getByText(/^\d+\.\d{2} EUR$/).innerText()
  await hydrated(page.getByRole('button', { name: 'Pay', exact: true }))
  return { orderCode, paymentRef: `vso_${orderCode}`, amount: Number(shown.replace(' EUR', '')) }
}

const RETURN_ROUTE = '**/api/payment/viva/return**'

// The stub's buttons run a SERVER ACTION that `redirect()`s to the return route — a route handler,
// not a page. Next's client first fetches the redirect target as an RSC payload, fails ("Failed
// to fetch RSC payload … Falling back to browser navigation") and then navigates: the return
// route is requested TWICE, ~20 ms apart (seen 2026-12-05). Real Viva sends the browser there
// ONCE. (The server also tries to pre-render the redirect target itself and logs "failed to get
// redirect response … fetch failed" under mkcert — it never reaches the route.) So the driver
// lets only the document navigation through; the concurrent-confirmation
// case is tested on purpose in failure-baseline.spec.ts (gap G14), not by accident everywhere.
async function resolveStub(page: Page, button: 'Pay' | 'Fail', returns: boolean): Promise<void> {
  let navigations = 0
  await page.unroute(RETURN_ROUTE)
  await page.route(RETURN_ROUTE, (route) => {
    if (!route.request().isNavigationRequest()) return route.abort()
    navigations++
    return returns ? route.continue() : route.abort()
  })
  await page.getByRole('button', { name: button, exact: true }).click()
  await expect
    .poll(() => navigations, { message: `the stub resolved the order and redirected to the return route` })
    .toBeGreaterThan(0)
  // The server action marked the order before it answered with the redirect.
  if (!returns) await page.unroute(RETURN_ROUTE)
}

/**
 * Press Pay: the stub order is paid. By default the browser then follows the Viva return
 * redirect (once). `returns: false` = the guest never comes back (tab closed, connection lost):
 * the order is paid at the provider, the return route is never reached.
 */
export async function stubPay(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  await resolveStub(page, 'Pay', opts.returns ?? true)
}

/** Press Fail: the stub order fails. `returns` as in `stubPay`. */
export async function stubFail(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  await resolveStub(page, 'Fail', opts.returns ?? true)
}

/** `POST /api/webhooks/viva` — one event, as Viva would send it. Returns the HTTP statuses. */
export async function deliverWebhook(
  orderCode: string,
  eventTypeId: VivaEventId,
  opts: { times?: number; transactionId?: string; concurrent?: boolean } = {},
): Promise<number[]> {
  const api = await playwrightRequest.newContext({ baseURL: USER_APP, ignoreHTTPSErrors: true })
  const send = async () => {
    const res = await api.post('/api/webhooks/viva', {
      data: {
        EventTypeId: eventTypeId,
        EventData: { TransactionId: opts.transactionId ?? stubTransactionId(orderCode), OrderCode: orderCode },
      },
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
