/**
 * Crash between "the provider took the instruction" and "we wrote it down" — track 036 Part C
 * F7, F8, F19 (gaps G5, G16), integration tests with INJECTED faults.
 *
 * These cannot be forced in a browser: the fault is a DB write that fails (or a process that
 * dies) right after the provider call returned. Each case injects it with a spy and then asks
 * what the system still knows about the money.
 *
 * RED-FIRST CONVENTION. A case marked `it.fails` documents behaviour that is WRONG TODAY: the
 * assertions describe the contract AFTER the fix, so they fail now and vitest reports the test as
 * passed. The fix task flips `it.fails` → `it` (vitest turns an `it.fails` red by itself the moment
 * the product starts to honour the contract). The plain `it` next to each one pins the facts that
 * hold before AND after the fix, so an `it.fails` cannot go quiet for the wrong reason (a broken
 * fixture also "fails").
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser,
  createTestPartnerAccount,
  createTestSite,
  createTestInventoryItem,
  createTestReservation,
  createTestVivaTerminal,
  createTestSettings,
  createTestServiceFee,
  createTestRestaurant,
  createTestTable,
  createTestTableTab,
  createTestProduct,
  createTestOrder,
  createTestOrderItem,
  createTestSubscription,
  resetCounter,
} from './test/fixtures'
import { applyTransition } from './reservation-machine-apply'
import { confirmPaidByRef } from './payment-confirm'
import { createTestTableReservation } from './test/fixtures'
import { claimTabForPayment, createOnlineCheckout } from './checkout'
import { siteDayBounds } from './site-day'
import { checkoutStubState, stubState, vivaRefFromSession, getVivaClient } from './viva'

const f19 = vi.hoisted(() => ({ refund: vi.fn(), sent: [] as string[] }))
vi.mock('./email', () => ({
  sendEmail: vi.fn(async (m: { subject: string }) => {
    f19.sent.push(m.subject)
    return { id: 'mock-email' }
  }),
}))
// The refund dispatcher and the provider reader are seams (no real provider is called).
vi.mock('./refund', () => ({ issueReservationRefund: f19.refund }))
vi.mock('./payment-provider-state', () => ({
  fetchProviderPayment: vi.fn().mockResolvedValue({ state: 'paid', amount: null }),
  closeProviderCheckout: vi.fn().mockResolvedValue('canceled'),
}))
const refundMock = f19.refund
const emailsSent = f19.sent

// The terminal stub is wrapped (not replaced), as in viva-collect.integration.test.ts: every call
// runs the real stub against the shared session store; `sale` records what was sent and WHEN the
// provider had accepted it.
const sale = vi.hoisted(() => ({ accepted: false, requests: [] as Array<{ sessionId: string; amount: number }> }))

vi.mock('./viva', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./viva')>()
  const client = actual.createStubVivaClient()
  return {
    ...actual,
    getVivaClient: () => ({
      ...client,
      createSale: async (req: Parameters<typeof client.createSale>[0]) => {
        const res = await client.createSale(req)
        sale.requests.push({ sessionId: req.sessionId, amount: req.amount })
        sale.accepted = true
        return res
      },
    }),
  }
})

const INJECTED = 'injected fault: the DB write after the provider call failed'
const HELSINKI = { latitude: 60.1699, longitude: 24.9384 }

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  resetCounter()
  sale.accepted = false
  sale.requests.length = 0
  f19.refund.mockReset().mockResolvedValue({ status: 'ok', provider: 'viva' })
  f19.sent.length = 0
  stubState.reset()
  checkoutStubState.reset()
})

afterEach(() => {
  vi.restoreAllMocks()
  stubState.reset()
  checkoutStubState.reset()
})

afterAll(async () => {
  await disconnectDatabase()
})

// ─── F7 — terminal: the sale is at the provider, the ref write fails ─────────

/**
 * A cash walk-in, `collect.start` by card, and the FIRST `reservation.update` issued after the
 * Viva terminal accepted the sale throws (the process "dies" between `createSale` and the ref
 * write, packages/data/src/reservation-machine-apply.ts:715 → :737 `runCollectStartCard`).
 */
async function collectWithRefWriteFailing() {
  const user = await createTestUser()
  await createTestPartnerAccount(user.id, { vivaMerchantId: 'merchant_1' })
  const site = await createTestSite(user.id, { type: 'paid', price: 10 })
  const terminal = await createTestVivaTerminal(site.id)
  const settings = await createTestSettings()
  await createTestServiceFee(settings.id, {
    siteId: site.id, serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0.49, percentage: null,
  })
  const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
  const { start, end } = siteDayBounds(HELSINKI)
  const reservation = await createTestReservation(user.id, site.id, [item.id], {
    status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(),
    paymentRef: null, paymentAmount: 10, from: start, to: end,
  })

  let injected = 0
  const realUpdate = prisma.reservation.update.bind(prisma.reservation)
  vi.spyOn(prisma.reservation, 'update').mockImplementation(((args: Parameters<typeof realUpdate>[0]) => {
    if (sale.accepted && injected === 0) {
      injected++
      throw new Error(INJECTED)
    }
    return realUpdate(args)
  }) as unknown as typeof prisma.reservation.update)

  const outcome = await applyTransition(reservation.id, 'collect.start', {
    collect: { method: 'card', terminalId: terminal.terminalId },
  }).then(
    (result) => ({ threw: null as string | null, result }),
    (err: unknown) => ({ threw: err instanceof Error ? err.message : String(err), result: null }),
  )
  vi.restoreAllMocks()

  const after = await prisma.reservation.findUniqueOrThrow({ where: { id: reservation.id } })
  return { reservation, after, outcome, injected }
}

describe('F7 (G5, fix M3) — Viva terminal: ref write fails after createSale', () => {
  it('the sale IS at the provider for the guest total (holds before and after the fix)', async () => {
    const { reservation, after } = await collectWithRefWriteFailing()
    expect(sale.requests).toHaveLength(1)
    expect(sale.requests[0]!.amount).toBe(1049) // venue 10.00 + fee 0.49
    const session = await getVivaClient().getSession(sale.requests[0]!.sessionId)
    expect(['pending', 'approved']).toContain(session.state) // the terminal is taking / has taken the card
    // Whatever else happened, the walk-in itself survives.
    expect(after.id).toBe(reservation.id)
    expect(after.operationalStatus).toBe('walked-in')
  })

  // GAP G5 (terminal), FIXED by M3 (track 036). `runCollectStartCard` used to mint the session
  // id, call `createSale`, and only THEN write `paymentRef = viva_<sessionId>` + `processing`;
  // when that write failed the terminal still took the card but nothing in the DB named the
  // session (reservation `paid-in-cash`, ref NULL, no fee — staff would take the money again in
  // cash). Now `viva_<sessionId>`, `processing`, the fee snapshot and the PaymentAttempt are
  // persisted BEFORE `createSale`, so the session stays findable whatever fails afterwards.
  // (The injected fault — "the first reservation.update after the sale was accepted" — now has
  // no write left to hit: that IS the fix. `payment-attempt.integration.test.ts` pins the order
  // itself by reading the DB from inside `createSale`.)
  it('the reservation still names the provider session, so the sale is recoverable', async () => {
    const { after } = await collectWithRefWriteFailing()
    expect(sale.requests).toHaveLength(1)
    expect(after.paymentRef).toBe(vivaRefFromSession(sale.requests[0]!.sessionId))
    expect(after.status).toBe('processing')
    expect(after.guestServiceFee).toBe(0.49)
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({ where: { ref: after.paymentRef! } })
    expect(attempt).toMatchObject({ provider: 'viva-terminal', kind: 'reservation', entityId: after.id, collect: true, status: 'open' })
  })
})

// ─── F8 — online: the checkout is at the provider, the ref write fails ───────

/**
 * A dine-in tab with one round, claimed for payment exactly as `POST /api/payment/create` does
 * (`claimTabForPayment` → `createOnlineCheckout`), on the Viva checkout stub; the write that
 * records the provider's ref on the tab throws. The route's own catch would release the claim —
 * a process that dies there cannot, and that is what the missing `catch` here stands for.
 */
async function tabCheckoutWithRefWriteFailing() {
  const user = await createTestUser()
  const partner = await createTestPartnerAccount(user.id, {
    vivaMerchantId: 'merchant_1',
    vivaVerificationStatus: 'verified',
    paymentProvider: 'viva',
  })
  await createTestSubscription(partner.userId, 'PRO')
  const site = await createTestSite(user.id, { vat: 14, paymentProvider: 'viva' })
  const settings = await createTestSettings()
  await createTestServiceFee(settings.id, {
    siteId: site.id, serviceCode: 'food-and-beverage', chargeType: 'fixed', feeAmount: 0.35, percentage: null,
  })
  const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
  const table = await createTestTable(restaurant.id)
  const tab = await createTestTableTab(table.id, site.id, { restaurantId: restaurant.id })
  const product = await createTestProduct(site.id, { price: 8.0, tax: 14, totalPrice: 8.0 })
  const order = await createTestOrder(user.id, site.id, {
    tabId: tab.id, status: 'accepted', paymentAmount: 16.0, totalPrice: 16.0, paymentRef: null,
  })
  await createTestOrderItem(order.id, product.id, { quantity: 2, price: 8.0, totalPrice: 16.0 })

  const input = {
    kind: 'tab' as const,
    tabId: tab.id,
    provider: 'viva' as const,
    redirectUrl: 'https://test.sunbnb.app/tables/x',
    webhookUrl: 'https://test.sunbnb.app/api/webhooks/viva',
  }
  return { tab, input }
}

/** Fail the tab's ref write once (`markTabCheckoutStarted` → `prisma.tableTab.update`). */
function failNextTabRefWrite() {
  let injected = 0
  const realUpdate = prisma.tableTab.update.bind(prisma.tableTab)
  vi.spyOn(prisma.tableTab, 'update').mockImplementation(((args: Parameters<typeof realUpdate>[0]) => {
    const data = args.data as { paymentRef?: unknown }
    if (injected === 0 && typeof data.paymentRef === 'string') {
      injected++
      throw new Error(INJECTED)
    }
    return realUpdate(args)
  }) as unknown as typeof prisma.tableTab.update)
  return () => injected
}

describe('F8 (G5, fixes M1 + M5) — online checkout: ref write fails after the provider create', () => {
  it('without a fault the same fixture checks out: tab claimed, vso_ ref and fee snapshot stored', async () => {
    const { tab, input } = await tabCheckoutWithRefWriteFailing()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const result = await createOnlineCheckout(input)
    expect(result).toMatchObject({ status: 'ok' })
    const after = await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })
    expect(after.status).toBe('pending_payment')
    expect(after.paymentRef).toMatch(/^vso_\d{16}$/)
    expect(after.guestServiceFee).toBe(0.35)
    if (result.status === 'ok') expect(result.paymentRef).toBe(after.paymentRef)
  })

  // GAP G5 (online). `createOnlineCheckout` (packages/data/src/checkout.ts:461) awaits `recordStarted`
  // AFTER the adapter created the provider order, with nothing around it: when the write fails
  // (or the process dies there) the tab stays CLAIMED — `pending_payment` — with `paymentRef`
  // NULL. Observed 2026-12-05: `createOnlineCheckout` rejects with the DB error; the tab is
  // `pending_payment` / ref NULL; a new payer is refused (`claimTabForPayment` → `in_progress`,
  // HTTP 409 "Payment already in progress"); reconcile never sees it (its tab sweep requires
  // `paymentRef: { not: null }`, apps/user/app/api/reconcile/route.ts:243) and `GET /api/tabs/[id]`
  // polls only a tab WITH a ref. Nobody can pay, nobody can clear it — and the provider order
  // that was minted is payable but unknown to us.
  // FIXED by M1 (track 036), with M5's reconcile half still to come. Contract after the fix:
  //   - the attempt holds the minted ref BEFORE the payable is written, so the provider order stays
  //     findable by ref (`findAttemptByRef`), closed `superseded` because nobody was handed it;
  //   - when the process survives the failed write (this test), `createOnlineCheckout` releases the
  //     tab claim itself and rethrows, so a new claim succeeds IMMEDIATELY;
  //   - when the process dies there, nothing runs: the dead claim is recognised by its attempt
  //     (`creating` past STALE_CLAIM_MS, or `open` with a null tab ref past RECORD_GRACE_MS) and
  //     `claimTabForPayment` then releases it — covered in `payment-attempt.integration.test.ts`.
  it('the tab is not left wedged: the party can start a payment again', async () => {
    const { tab, input } = await tabCheckoutWithRefWriteFailing()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const injected = failNextTabRefWrite()
    await createOnlineCheckout(input).catch(() => undefined) // the "crash"
    expect(injected()).toBe(1)
    vi.restoreAllMocks()

    const after = await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })
    const wedged = after.status === 'pending_payment' && after.paymentRef === null
    expect(wedged, `tab ${after.status} with paymentRef ${after.paymentRef}`).toBe(false)
    // Either the claim was released (a new claim succeeds) or a payment is properly in flight.
    if (after.paymentRef === null) expect(await claimTabForPayment(tab.id)).toBe('claimed')

    // The minted provider order is still findable: the attempt got the ref first.
    const attempt = await prisma.paymentAttempt.findFirstOrThrow({ where: { entityId: tab.id } })
    expect(attempt.ref).toMatch(/^vso_\d{16}$/)
    expect(attempt.status).toBe('superseded')
  })
})

// ─── F19 — provider amount ≠ what we expect ──────────────────────────────────

describe('F19 (G16, fix M4) — a confirm compares the provider amount with venue amount + fee', () => {
  // `confirmPaidByRef(ref, { providerAmount })` (packages/data/src/payment-confirm.ts) is the one
  // guarded confirm. The amount is what the provider reports in EUROS; the expected amount is
  // venue amount + the guest-fee snapshot (deposit: the deposit alone; legacy NULL fee: venue alone).
  async function reservation(over: Record<string, unknown>) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id, { vivaMerchantId: 'merchant_1', vivaVerificationStatus: 'verified' })
    const plan = await prisma.subscriptionPlan.findFirst({ where: { tier: 'PRO' } }) // `tier` is unique: reuse across calls
    if (plan) await prisma.subscription.create({ data: { partnerAccountId: partner.userId, planId: plan.id, status: 'ACTIVE' } })
    else await createTestSubscription(partner.userId, 'PRO')
    const site = await createTestSite(user.id, { type: 'paid', price: 10, vat: 21 })
    const settings = (await prisma.settings.findFirst()) ?? (await createTestSettings())
    await createTestServiceFee(settings.id, { siteId: site.id, serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0.49, percentage: null })
    const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
    return { user, partner, site, res: await createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentAmount: 10, ...over }) }
  }
  const invoices = (id: string) => prisma.invoice.count({ where: { reservationId: id } })

  it('amount === paymentAmount + guestServiceFee (cents) → confirms exactly as processConfirmed* does', async () => {
    const { res } = await reservation({ paymentRef: 'tr_f19_ok', guestServiceFee: 0.49 })
    expect((await confirmPaidByRef('tr_f19_ok', { providerAmount: 10.49 })).outcome).toBe('confirmed')
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })
    expect(after.status).toBe('complete')
    expect(await invoices(res.id)).toBeGreaterThanOrEqual(2) // PARTNER + the GUEST fee invoice
    expect(refundMock).not.toHaveBeenCalled()
  })

  it('a different amount → NOT confirmed (status, invoices, confirmation email untouched), full refund issued, attempt → orphan_refunded', async () => {
    const { res } = await reservation({ paymentRef: 'tr_f19_bad', guestServiceFee: 0.49 })
    const out = await confirmPaidByRef('tr_f19_bad', { providerAmount: 10 }) // the venue price without the fee
    expect(out.outcome).toBe('orphan_refunded')
    expect(await invoices(res.id)).toBe(0)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).status).not.toBe('complete')
    expect(refundMock).toHaveBeenCalledTimes(1)
    expect(refundMock.mock.calls[0]![0]).toBe('tr_f19_bad')
    expect(await prisma.paymentAttempt.findUniqueOrThrow({ where: { ref: 'tr_f19_bad' } })).toMatchObject({ status: 'orphan_refunded' })
    expect(emailsSent.filter((s) => /refunded/i.test(s))).toHaveLength(1)
    expect(emailsSent.filter((s) => /confirm/i.test(s) && !/could not/i.test(s))).toHaveLength(0)
  })

  it('a table deposit compares against depositAmount alone (no fee on a deposit)', async () => {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id, { vivaMerchantId: 'merchant_1' })
    const restaurant = await createTestRestaurant(partner.userId, {})
    const mk = (ref: string) =>
      createTestTableReservation(restaurant.id, { status: 'pending_payment', depositStatus: 'pending', depositAmount: 20, paymentRef: ref })
    const ok = await mk('tr_f19_dep_ok')
    expect((await confirmPaidByRef('tr_f19_dep_ok', { providerAmount: 20 })).outcome).toBe('confirmed')
    expect((await prisma.tableReservation.findUniqueOrThrow({ where: { id: ok.id } })).depositStatus).toBe('held')

    const bad = await mk('tr_f19_dep_bad')
    expect((await confirmPaidByRef('tr_f19_dep_bad', { providerAmount: 20.49 })).outcome).toBe('orphan_refunded')
    expect((await prisma.tableReservation.findUniqueOrThrow({ where: { id: bad.id } })).depositStatus).toBe('pending')
  })

  it('a legacy payable (guestServiceFee NULL) compares against paymentAmount alone', async () => {
    const { res } = await reservation({ paymentRef: 'tr_f19_legacy', guestServiceFee: null })
    expect((await confirmPaidByRef('tr_f19_legacy', { providerAmount: 10 })).outcome).toBe('confirmed')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).status).toBe('complete')
    const { res: res2 } = await reservation({ paymentRef: 'tr_f19_legacy2', guestServiceFee: null })
    expect((await confirmPaidByRef('tr_f19_legacy2', { providerAmount: 10.49 })).outcome).toBe('orphan_refunded')
    expect(await invoices(res2.id)).toBe(0)
  })
})
