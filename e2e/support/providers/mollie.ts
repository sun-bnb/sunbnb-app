import type { Page } from '@playwright/test'
import { expect, request as playwrightRequest } from '@playwright/test'
import { USER_APP } from '../env'
import { prisma } from '../prisma'
import { molliePayment, recentMolliePayments, waitForMollieStatus, type MolliePayment } from './mollie-api'

// Driver for the REAL Mollie TEST-MODE hosted checkout (track 036 P1b). The app runs Mollie in
// test mode whenever its env is not production; payments are created on the e2e partner's own
// Mollie organisation with the platform's `applicationFee` (= the guest service fee).
//
// EVERY Mollie selector and URL shape lives in this file. What the hosted pages look like
// (observed 2026-12-06, locale en-US):
//
//   1. `https://www.mollie.com/checkout/select-method/<id>` — the method list. `<id>` is the
//      payment id WITHOUT its `tr_` prefix, so the ref can be read off the URL. Header: the
//      organisation name and the amount (`€10.49`), the payment description, and the note
//      "Note: this is a testmode payment." Methods are `<button>`s: Card, iDEAL | Wero,
//      Bancontact, Bank transfer (what the e2e organisation's profile has enabled).
//   2. Card → `/checkout/credit-card/session/<id>` (a card form in Mollie Components iframes);
//      iDEAL → `/checkout/select-issuer/ideal/<id>` (a bank list) and only then the status page.
//      BANCONTACT goes straight to the status page, so the driver always takes Bancontact.
//      (Bank transfer also has a status picker — open | paid | expired — and makes the payment
//      `isCancelable: true`; not used.)
//   3. `https://www.mollie.com/checkout/test-mode?method=mistercash&token=<opaque>` — the
//      test-mode STATUS PICKER: radios `input[name="final_state"]` with values
//      open | paid | failed | canceled | expired and a submit `button[name="submit"]`
//      ("Continue ›"). No card data.
//        · PAID is final: the payment becomes `paid` and the browser is redirected to the
//          payment's `redirectUrl`.
//        · failed / canceled / expired are NOT final on a hosted checkout: Mollie sends the guest
//          BACK TO THE METHOD LIST to try again and the payment stays `open` (its
//          `_links.checkout` disappears, its `method` keeps the last one tried). A final
//          `failed` / `expired` cannot be produced from the hosted page (expiry is the payment's
//          own lifetime running out).
//   4. "‹ Previous page" (a `<form>` button on the method list and on every later step) is how a
//      guest ends a hosted payment without paying: on the METHOD LIST it makes the payment
//      `canceled` (final) and redirects the browser to the `redirectUrl`, exactly like a paid one.
//
//   - Both redirects back are HTTP redirects of a form POST. Playwright cannot route the hops of
//     a redirect chain, so "the guest never comes back" is done by answering the POST ourselves:
//     the request is sent to Mollie without following the redirect and the browser gets a blank
//     page instead (`submitToMollie`).
//   - `GET /v2/payments/<id>` → `_links.checkout.href` follows the guest: it is the URL of the
//     step the guest is on, and disappears once the payment is resolved (or after a failed try).
//   - A hosted (method-less or Bancontact) payment is NOT cancelable (`isCancelable: false`): the
//     product's `DELETE /v2/payments/<id>` is refused, so an abandoned checkout stays payable
//     until it expires — a late payment is the automatic-refund path, not the closed-checkout path.
//   - Webhooks: Mollie cannot reach `local.sunbnb.app`, so the TEST delivers them — a form POST
//     `id=tr_…` to `/api/webhooks/mollie`. The handler trusts nothing but the id: it re-fetches
//     the payment from Mollie, so the state must really exist there first. Mollie has ONE webhook
//     for every change; the "event" a test names is only a label for the reader.
//   - Refunds are real API calls in test mode. A refund is listed on the payment at once
//     (`queued` / `pending`); `amountRefunded` and the payment's own status do not change at once
//     (the status stays `paid`). `molliePayment().refunded` counts the listed refunds.

export const MOLLIE_REF = /^tr_[A-Za-z0-9]{1,50}$/

const CHECKOUT_URL = /^https:\/\/www\.mollie\.com\/checkout\//
const SELECT_METHOD_URL = /^https:\/\/www\.mollie\.com\/checkout\/select-method\/([A-Za-z0-9]+)/
const MOLLIE_CHECKOUT_ROUTE = 'https://www.mollie.com/checkout/**'

/** The values of the status picker. Only `paid` is final on a hosted checkout (see the header). */
export type MolliePick = 'paid' | 'failed' | 'canceled' | 'expired'

export interface MollieCheckout {
  paymentRef: string
  /** What Mollie charges the guest, in EUR (read from the Mollie API, not from the page). */
  amount: number
  /** The platform's application fee on the payment, in EUR. */
  applicationFee: number
}

/** The ref inside a hosted-checkout URL as the create routes return it (`…/select-method/<id>`). */
export function refOfMollieCheckoutUrl(checkoutUrl: string): string {
  const id = SELECT_METHOD_URL.exec(checkoutUrl)?.[1]
  if (!id) throw new Error(`not a Mollie checkout URL (…/checkout/select-method/<id>): ${checkoutUrl}`)
  return `tr_${id}`
}

// Which payment a page is looking at (the status-picker URL no longer names it).
const pagePayment = new WeakMap<Page, string>()

function refOf(page: Page): string {
  const ref = pagePayment.get(page)
  if (!ref) throw new Error('mollie driver: call onMollieCheckout(page) / openMollieCheckout(page, ref) first')
  return ref
}

const methodButton = (page: Page) => page.getByRole('button', { name: /Bancontact/ })
const statusRadio = (page: Page, pick: MolliePick | 'open') =>
  page.locator(`input[name="final_state"][value="${pick}"]`)
const continueButton = (page: Page) => page.locator('button[name="submit"]')
const previousPage = (page: Page) => page.getByRole('button', { name: /Previous page/ })

/** The browser has been sent to Mollie's hosted page: which payment, and what does it charge? */
export async function onMollieCheckout(page: Page, timeout = 45_000): Promise<MollieCheckout> {
  await expect(page, 'the guest is redirected to the Mollie hosted page').toHaveURL(CHECKOUT_URL, { timeout })
  await expect(page.getByText('this is a testmode payment'), 'Mollie runs in TEST mode').toBeVisible({ timeout })
  let ref: string
  const onMethodList = SELECT_METHOD_URL.exec(page.url())
  if (onMethodList) {
    ref = `tr_${onMethodList[1]}`
  } else {
    // Not on the method list (a single-method profile, a re-opened checkout): find the payment
    // whose current checkout step is this URL.
    const match = (await recentMolliePayments()).find((p) => p.checkoutUrl === page.url())
    if (!match) throw new Error(`mollie driver: no recent payment has its checkout at ${page.url().split('?')[0]}`)
    ref = match.id
  }
  const payment = await molliePayment(ref)
  expect(payment.status, `Mollie payment ${ref} is open`).toBe('open')
  // The page shows the same amount the API reports.
  await expect(page.getByText(`€${payment.amount.toFixed(2)}`).first(), 'the hosted page shows the amount').toBeVisible()
  pagePayment.set(page, ref)
  return { paymentRef: ref, amount: payment.amount, applicationFee: payment.applicationFee }
}

/** Open a payment's hosted page (again): a second tab, a reload, the link from the history. */
export async function openMollieCheckout(page: Page, ref: string): Promise<MolliePayment> {
  if (!MOLLIE_REF.test(ref)) throw new Error(`not a Mollie paymentRef (tr_…): ${ref}`)
  const payment = await molliePayment(ref)
  // A resolved payment has no checkout link any more; its old method-list URL then shows
  // whatever Mollie shows for a finished payment.
  await page.goto(payment.checkoutUrl ?? `https://www.mollie.com/checkout/select-method/${ref.slice('tr_'.length)}`)
  pagePayment.set(page, ref)
  return payment
}

/** From the method list to the test-mode status picker (Bancontact: no issuer / card step). */
async function toStatusPicker(page: Page, timeout = 30_000): Promise<void> {
  const picker = statusRadio(page, 'paid')
  await expect(methodButton(page).or(picker).first(), 'the Mollie method list or status picker').toBeVisible({ timeout })
  if (!(await picker.isVisible())) await methodButton(page).click()
  await expect(picker, 'the Mollie test-mode status picker').toBeVisible({ timeout })
}

/**
 * Run `submit` (a click that POSTs a Mollie form) and wait until MOLLIE reports `status`.
 * `returns: true` lets the browser follow Mollie's redirect back to the product. `returns: false`
 * = the guest never comes back: the navigation is answered here — sent to Mollie WITHOUT
 * following its redirect — and once Mollie points the browser away from mollie.com the page gets
 * a blank document instead (a redirect hop cannot be routed, see the header).
 */
async function submitToMollie(
  page: Page,
  submit: () => Promise<void>,
  status: 'paid' | 'canceled',
  returns: boolean,
): Promise<void> {
  const ref = refOf(page)
  let dropped = 0
  await page.unroute(MOLLIE_CHECKOUT_ROUTE)
  if (!returns) {
    await page.route(MOLLIE_CHECKOUT_ROUTE, async (route) => {
      if (!route.request().isNavigationRequest()) return route.fallback()
      const response = await route.fetch({ maxRedirects: 0 })
      const location = response.headers()['location'] ?? ''
      const leavesMollie = response.status() >= 300 && response.status() < 400 && !/^(https:\/\/www\.mollie\.com)?\//.test(location)
      if (!leavesMollie) return route.fulfill({ response })
      dropped++
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>e2e</title>the guest never came back' })
    })
  }
  await submit()
  await waitForMollieStatus(ref, [status])
  if (returns) {
    await expect(page, 'Mollie sends the browser back to the product').toHaveURL(new RegExp(`^${USER_APP}/`), {
      timeout: 45_000,
    })
  } else {
    await expect.poll(() => dropped, { message: "Mollie's redirect back was dropped", timeout: 20_000 }).toBeGreaterThan(0)
    await page.unroute(MOLLIE_CHECKOUT_ROUTE)
    await page.goto('about:blank')
  }
}

/** The guest pays: Bancontact → status "Paid" → Continue. */
export async function molliePay(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  await toStatusPicker(page)
  await statusRadio(page, 'paid').check()
  await submitToMollie(page, () => continueButton(page).click(), 'paid', opts.returns ?? true)
}

/**
 * The guest backs out: "‹ Previous page" on the method list — the payment is `canceled` (the one
 * final non-paid state a guest can reach on the hosted page; the product treats canceled, failed
 * and expired alike).
 */
export async function mollieCancel(page: Page, opts: { returns?: boolean } = {}): Promise<void> {
  await expect(methodButton(page), 'the Mollie method list').toBeVisible({ timeout: 30_000 })
  await submitToMollie(page, () => previousPage(page).click(), 'canceled', opts.returns ?? true)
}

/**
 * A payment attempt is DECLINED on the status picker ("Failed"; or `canceled` / `expired`): Mollie
 * puts the guest back on the method list, the payment stays `open` and can still be paid.
 */
export async function mollieDeclineAndStay(page: Page, pick: Exclude<MolliePick, 'paid'> = 'failed'): Promise<void> {
  const ref = refOf(page)
  await toStatusPicker(page)
  await statusRadio(page, pick).check()
  await continueButton(page).click()
  await expect(page, 'Mollie puts the guest back on the method list').toHaveURL(SELECT_METHOD_URL, { timeout: 30_000 })
  await expect(methodButton(page)).toBeVisible()
  expect((await molliePayment(ref)).status, 'a declined attempt leaves the hosted payment open').toBe('open')
}

/**
 * The guest tries to pay on the hosted page that is open and never comes back. `false` = Mollie
 * no longer lets this payment be paid (the product closed it, or it is otherwise dead);
 * `true` = Mollie now says PAID.
 */
export async function tryMolliePay(page: Page): Promise<boolean> {
  const ref = refOf(page)
  const before = await molliePayment(ref)
  if (before.status === 'paid') return true
  if (before.status !== 'open') return false
  try {
    await molliePay(page, { returns: false })
    return true
  } catch (err) {
    await page.unroute(MOLLIE_CHECKOUT_ROUTE).catch(() => undefined)
    const after = await molliePayment(ref)
    if (after.status === 'paid') return true
    if (after.status === 'open') throw err // the page broke, the payment is still payable: not an answer
    return false
  }
}

/**
 * `POST /api/webhooks/mollie` — the form body `id=tr_…`, as Mollie sends it. Returns the HTTP
 * statuses. The handler re-fetches the payment, so what happens depends ONLY on Mollie's state.
 */
export async function deliverMollieWebhook(
  ref: string,
  opts: { times?: number; concurrent?: boolean } = {},
): Promise<number[]> {
  if (!MOLLIE_REF.test(ref)) throw new Error(`not a Mollie paymentRef (tr_…): ${ref}`)
  const api = await playwrightRequest.newContext({ baseURL: USER_APP, ignoreHTTPSErrors: true })
  const send = async () => (await api.post('/api/webhooks/mollie', { form: { id: ref }, timeout: 60_000 })).status()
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

/** How many payables hold a ref right now (any kind). */
export async function holdersOf(ref: string): Promise<number> {
  return (
    (await prisma.reservation.count({ where: { paymentRef: ref } })) +
    (await prisma.tableTab.count({ where: { paymentRef: ref } })) +
    (await prisma.order.count({ where: { paymentRef: ref } })) +
    (await prisma.rentalBooking.count({ where: { paymentRef: ref } })) +
    (await prisma.tableReservation.count({ where: { paymentRef: ref } }))
  )
}

/**
 * Does Mollie report the payment REFUNDED in full? A direct read of the provider. Kept to the
 * same contract as the Viva reader: only for a ref NO payable holds any more (an orphan) — a
 * held ref is answered by `RailDriver.read` + the payable's own books instead.
 */
export async function mollieOrphanRefunded(ref: string): Promise<boolean> {
  if ((await holdersOf(ref)) > 0) {
    throw new Error(`mollieOrphanRefunded: a payable still holds ${ref} — read the provider with RailDriver.read instead`)
  }
  return (await molliePayment(ref)).refunded
}
