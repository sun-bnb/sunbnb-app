/**
 * The guarded confirm / fail / abandon / sweep paths (track 036 M2, M4, M5, M8), real DB.
 *
 * Providers are the in-repo Viva stub (checkout creation) plus two seams mocked at module level:
 * `./refund` (the refund dispatcher) and `./payment-provider-state` (what the provider says about a
 * ref, and closing a checkout). Everything else — attempts, payables, invoices, the CAS inside
 * `processConfirmed*` — is the real thing.
 *
 * What these pin (each fails when the bug it names exists):
 *   - G6/G16/G19: a paid event for a canceled / deleted / re-let / mismatching payable is REFUNDED
 *     in full once, the guest emailed once, and nothing is revived or invoiced;
 *   - exactly one confirmation under concurrent confirms; exactly one winner of confirm vs fail;
 *   - G3/G7: a failure for a stale ref leaves the live payment alone; a failure closes the attempt
 *     so a retry succeeds immediately (tab, deposit, rental collect reverts to cash);
 *   - G1: cleanup never deletes a paid checkout; an open one is closed and its late payment refunded;
 *   - G15: a provider-initiated refund settles the guest fee idempotently.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  refund: vi.fn(),
  providerPayment: vi.fn(),
  closeCheckout: vi.fn(),
  emails: [] as Array<{ to: string; subject: string }>,
}))

vi.mock('./email', () => ({
  sendEmail: vi.fn(async (m: { to: string; subject: string }) => {
    mocks.emails.push({ to: m.to, subject: m.subject })
    return { id: 'mock-email' }
  }),
}))
vi.mock('./reservation-emails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reservation-emails')>()),
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./mollie-tokens', () => ({ getValidMollieToken: vi.fn().mockResolvedValue('access_tok') }))
vi.mock('./refund', () => ({ issueReservationRefund: mocks.refund }))
vi.mock('./payment-provider-state', () => ({
  fetchProviderPayment: mocks.providerPayment,
  closeProviderCheckout: mocks.closeCheckout,
}))

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestSettings, createTestServiceFee,
  createTestInventoryItem, createTestReservation, createTestRentalItem, createTestRentalBooking,
  createTestProduct, createTestOrder, createTestOrderItem, createTestRestaurant, createTestTable,
  createTestTableTab, createTestTableReservation, createTestSubscription, resetCounter,
} from './test/fixtures'
import { createOnlineCheckout, claimTabForPayment, type CheckoutInput } from './checkout'
import { claimAttempt, attachRef, closeAttemptByRef, findAttemptByRef, rentalGroupAnchor } from './payment-attempt'
import {
  confirmPaidByRef, failPaymentByRef, retryOrphanRefunds, settleRefundedByRef, listStaleAttempts,
  reconcileAttempt, findPaymentEntityByRef,
} from './payment-confirm'
import { abandonCheckout } from './payment-abandon'
import { ORPHAN_REFUND_SUBJECT, sendConfirmationEmail } from './reservation-emails'
import { checkoutStubState, stubState } from './viva'
import {
  processConfirmedReservation, processConfirmedOrder, processConfirmedRentalBooking, processConfirmedTabPayment,
} from './payment'

const OPTS = { redirectUrl: 'https://x/r', webhookUrl: 'https://x/w' }
const FEE = 0.49

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  resetCounter()
  checkoutStubState.reset()
  stubState.reset()
  mocks.emails.length = 0
  vi.mocked(sendConfirmationEmail).mockClear()
  mocks.refund.mockReset().mockResolvedValue({ status: 'ok', provider: 'viva' })
  mocks.providerPayment.mockReset().mockResolvedValue({ state: 'paid', amount: null })
  mocks.closeCheckout.mockReset().mockResolvedValue('canceled')
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(async () => {
  await disconnectDatabase()
})

// ─── fixtures (each starts a REAL checkout on the Viva stub, so attempt + payable agree) ─────────

async function venue(serviceCode: string, vat = 21) {
  const user = await createTestUser()
  const partner = await createTestPartnerAccount(user.id, {
    vivaMerchantId: 'merchant_1', vivaVerificationStatus: 'verified', paymentProvider: 'viva',
    mollieAccessToken: 'tok', mollieProfileId: 'pfl_1',
  })
  // Several venues per test share one plan row (`tier` is unique) and one Settings row.
  const plan = await prisma.subscriptionPlan.findFirst({ where: { tier: 'PRO' } })
  if (plan) await prisma.subscription.create({ data: { partnerAccountId: partner.userId, planId: plan.id, status: 'ACTIVE' } })
  else await createTestSubscription(partner.userId, 'PRO')
  const site = await createTestSite(user.id, { type: 'paid', price: 10, vat, rentalVat: vat, paymentProvider: 'viva' })
  const settings = (await prisma.settings.findFirst()) ?? (await createTestSettings())
  if (!(await prisma.serviceFee.findFirst({ where: { settingsId: settings.id, serviceCode } }))) {
    await createTestServiceFee(settings.id, { serviceCode, chargeType: 'fixed', feeAmount: FEE, percentage: null })
  }
  return { user, partner, site }
}

async function checkout(input: CheckoutInput): Promise<string> {
  const out = await createOnlineCheckout(input)
  if (out.status !== 'ok') throw new Error(`checkout failed: ${JSON.stringify(out)}`)
  return out.paymentRef
}

async function startReservation() {
  const { user, partner, site } = await venue('sunbed-rental')
  const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
  const res = await createTestReservation(user.id, site.id, [item.id], { status: 'pending', paymentAmount: 10, paymentRef: null })
  const ref = await checkout({ kind: 'reservation', reservationId: res.id, provider: 'viva', ...OPTS })
  return { user, partner, site, id: res.id, ref }
}

async function startRental(n = 2, collect = false) {
  const { user, partner, site } = await venue('equipment-rental')
  const item = await createTestRentalItem(site.id)
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    ids.push((await createTestRentalBooking(user.id, site.id, item.id, { paymentAmount: 10, status: 'pending', paymentRef: null })).id)
  }
  const ref = await checkout({
    kind: 'rental', rentalBookingIds: ids, provider: 'viva', ...OPTS,
    ...(collect ? { metadataExtra: { collect: true } } : {}),
  })
  return { user, partner, site, ids, id: rentalGroupAnchor(ids), ref }
}

async function startOrder() {
  const { user, partner, site } = await venue('food-and-beverage', 14)
  const product = await createTestProduct(site.id, { price: 15, tax: 14, totalPrice: 15 })
  const order = await createTestOrder(user.id, site.id, { paymentAmount: 15, paymentRef: null, status: 'pending' })
  await createTestOrderItem(order.id, product.id, { price: 15, totalPrice: 15 })
  const ref = await checkout({ kind: 'order', orderId: order.id, provider: 'viva', ...OPTS })
  return { user, partner, site, id: order.id, ref }
}

async function startTab() {
  const { user, partner, site } = await venue('food-and-beverage', 14)
  const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
  const table = await createTestTable(restaurant.id)
  const tab = await createTestTableTab(table.id, site.id, { restaurantId: restaurant.id })
  const product = await createTestProduct(site.id, { price: 8, tax: 14, totalPrice: 8 })
  const order = await createTestOrder(user.id, site.id, { tabId: tab.id, status: 'accepted', paymentAmount: 16, totalPrice: 16, paymentRef: null })
  await createTestOrderItem(order.id, product.id, { quantity: 2, price: 8, totalPrice: 16, tax: 14 })
  expect(await claimTabForPayment(tab.id)).toBe('claimed')
  const input: CheckoutInput = { kind: 'tab', tabId: tab.id, provider: 'viva', ...OPTS }
  const ref = await checkout(input)
  return { user, partner, site, restaurant, id: tab.id, ref, input }
}

async function startDeposit() {
  const { user, partner, site } = await venue('sunbed-rental')
  const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
  const tr = await createTestTableReservation(restaurant.id, {
    status: 'pending_payment', depositStatus: 'pending', depositAmount: 20, paymentRef: null,
  })
  const input: CheckoutInput = { kind: 'table-deposit', tableReservationId: tr.id, provider: 'viva', ...OPTS }
  const ref = await checkout(input)
  return { user, partner, site, restaurant, id: tr.id, ref, input }
}

const refundEmails = () => mocks.emails.filter((e) => e.subject === ORPHAN_REFUND_SUBJECT)
const invoiceCount = (where: Record<string, unknown>) => prisma.invoice.count({ where })

// ─── confirm: the happy path, per payable kind ───────────────────────────────

describe('confirmPaidByRef — confirms exactly once, per kind', () => {
  it('reservation: confirmed with the right amount; replays are `already`; ONE PARTNER + ONE GUEST invoice, ONE email', async () => {
    const { id, ref } = await startReservation()
    const first = await confirmPaidByRef(ref, { providerAmount: 10.49 })
    expect(first).toMatchObject({ outcome: 'confirmed', kind: 'reservation', entityId: id })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'complete', paymentRef: ref })
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'paid', activeKey: null })

    expect((await confirmPaidByRef(ref, { providerAmount: 10.49 })).outcome).toBe('already')
    expect((await confirmPaidByRef(ref)).outcome).toBe('already')

    expect(await invoiceCount({ reservationId: id, issuerType: 'PARTNER' })).toBe(1)
    expect(await invoiceCount({ reservationId: id, issuerType: 'PLATFORM', recipientType: 'GUEST' })).toBe(1)
    expect(vi.mocked(sendConfirmationEmail)).toHaveBeenCalledTimes(1)
    expect(mocks.refund).not.toHaveBeenCalled()
  })

  it('order', async () => {
    const { id, ref } = await startOrder()
    expect((await confirmPaidByRef(ref, { providerAmount: 15.49 })).outcome).toBe('confirmed')
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('complete')
    expect((await findAttemptByRef(ref))?.status).toBe('paid')
    expect((await confirmPaidByRef(ref)).outcome).toBe('already')
    expect(await invoiceCount({ orderId: id, issuerType: 'PARTNER' })).toBe(1)
  })

  it('rental group: every booking of the group completes together', async () => {
    const { ids, id, ref } = await startRental(2)
    expect(await confirmPaidByRef(ref, { providerAmount: 20.49 })).toMatchObject({ outcome: 'confirmed', kind: 'rental-booking', entityId: id })
    const rows = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
    expect(rows.map((b) => b.status)).toEqual(['complete', 'complete'])
    expect((await confirmPaidByRef(ref)).outcome).toBe('already')
    expect((await findAttemptByRef(ref))?.status).toBe('paid')
  })

  it('tab', async () => {
    const { id, ref } = await startTab()
    expect((await confirmPaidByRef(ref, { providerAmount: 16.49 })).outcome).toBe('confirmed')
    expect(await prisma.tableTab.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'paid', openTableId: null })
    expect((await confirmPaidByRef(ref)).outcome).toBe('already')
    expect((await findAttemptByRef(ref))?.status).toBe('paid')
  })

  it('table deposit: compares against the deposit alone (no fee); confirmed once, then `already`', async () => {
    const { id, ref } = await startDeposit()
    expect((await confirmPaidByRef(ref, { providerAmount: 20 })).outcome).toBe('confirmed')
    expect(await prisma.tableReservation.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'confirmed', depositStatus: 'held', paymentRef: ref,
    })
    expect((await confirmPaidByRef(ref, { providerAmount: 20 })).outcome).toBe('already')
    expect((await findAttemptByRef(ref))?.status).toBe('paid')
  })

  it('findPaymentEntityByRef: the payable holding the ref, then null once nothing holds it', async () => {
    const { id, ref } = await startReservation()
    expect(await findPaymentEntityByRef(ref)).toMatchObject({ type: 'reservation', entityId: id })
    expect(await findPaymentEntityByRef('vso_0000000000000000')).toBeNull()
  })

  it('a legacy payable (guestServiceFee NULL, no attempt) compares against the venue amount alone', async () => {
    const { user, site } = await venue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const make = (ref: string) =>
      createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: ref, paymentAmount: 10, guestServiceFee: null })
    const ok = await make('tr_legacy_ok')
    expect((await confirmPaidByRef('tr_legacy_ok', { providerAmount: 10 })).outcome).toBe('confirmed')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: ok.id } })).status).toBe('complete')

    const bad = await make('tr_legacy_bad')
    const res = await confirmPaidByRef('tr_legacy_bad', { providerAmount: 10.49 }) // the guest-fee total on a legacy payable
    expect(res.outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: bad.id } })).status).not.toBe('complete')
    expect(await invoiceCount({ reservationId: bad.id })).toBe(0)
  })
})

// ─── confirm: orphan payments are refunded, never revived ────────────────────

describe('confirmPaidByRef — a payment that cannot be honoured is refunded in full', () => {
  it('late paid for a CANCELED rental: refunded once, stays canceled, guest emailed once, no invoices', async () => {
    const { ids, ref, partner } = await startRental(2)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'canceled' } })

    const first = await confirmPaidByRef(ref, { providerAmount: 20.49 })
    expect(first.outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(mocks.refund.mock.calls[0]![0]).toBe(ref)
    expect(mocks.refund.mock.calls[0]![1]).toBe(partner.userId)

    const rows = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
    expect(rows.map((b) => b.status)).toEqual(['canceled', 'canceled'])
    expect(await invoiceCount({ paymentRef: ref })).toBe(0)
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'orphan_refunded', activeKey: null })
    expect((await findAttemptByRef(ref))?.refundedAt).toBeInstanceOf(Date)
    expect(refundEmails()).toHaveLength(1)

    // A replayed paid event does nothing at all.
    expect((await confirmPaidByRef(ref)).outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(refundEmails()).toHaveLength(1)
  })

  it('paid for a DELETED reservation (only the attempt remains): refunded, guest emailed at the remembered address', async () => {
    const { id, ref, user } = await startReservation()
    await prisma.reservation.delete({ where: { id } })
    const res = await confirmPaidByRef(ref, { providerAmount: 10.49 })
    expect(res.outcome).toBe('orphan_refunded')
    expect(res).toMatchObject({ kind: 'reservation', entityId: id })
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(refundEmails()).toEqual([{ to: user.email, subject: ORPHAN_REFUND_SUBJECT }])
    expect((await findAttemptByRef(ref))?.status).toBe('orphan_refunded')
  })

  it('a paid event for a SUPERSEDED ref while another attempt is live: the old one is refunded, the live one untouched', async () => {
    const { id, ref: oldRef } = await startReservation()
    await closeAttemptByRef(oldRef, 'superseded')
    const live = await claimAttempt({ provider: 'viva', kind: 'reservation', entityId: id, amount: 10.49 })
    expect(live.status).toBe('claimed')
    if (live.status !== 'claimed') return
    await attachRef(live.attempt.id, 'vso_9999999999999999', { checkoutUrl: 'https://x/live' })
    await prisma.reservation.update({ where: { id }, data: { paymentRef: 'vso_9999999999999999' } })

    expect((await confirmPaidByRef(oldRef)).outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(mocks.refund.mock.calls[0]![0]).toBe(oldRef)
    // The live payment is exactly as it was.
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'processing', paymentRef: 'vso_9999999999999999' })
    expect(await findAttemptByRef('vso_9999999999999999')).toMatchObject({ status: 'open' })
    expect(await invoiceCount({ reservationId: id })).toBe(0)
  })

  it('amount mismatch (G16): not confirmed, refunded in full, the payable is failed rather than left processing', async () => {
    const { id, ref } = await startReservation()
    const res = await confirmPaidByRef(ref, { providerAmount: 5 })
    expect(res.outcome).toBe('orphan_refunded')
    expect(res.reason).toMatch(/amount mismatch/)
    expect(await invoiceCount({ reservationId: id })).toBe(0)
    expect(vi.mocked(sendConfirmationEmail)).not.toHaveBeenCalled()
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('payment_failed')
    expect(refundEmails()).toHaveLength(1)
  })

  it('a table deposit with the wrong amount is refunded, the hold is not confirmed', async () => {
    const { id, ref } = await startDeposit()
    expect((await confirmPaidByRef(ref, { providerAmount: 20.49 })).outcome).toBe('orphan_refunded')
    expect(await prisma.tableReservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'pending_payment', depositStatus: 'pending' })
  })

  it('a canceled payable we never confirmed, with NO attempt (pre-ledger), is still refunded (an attempt row is written to carry it)', async () => {
    const { user, site } = await venue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const r = await createTestReservation(user.id, site.id, [item.id], { status: 'canceled', paymentRef: 'tr_prelegacy', paymentAmount: 10, guestServiceFee: null })
    expect((await confirmPaidByRef('tr_prelegacy')).outcome).toBe('orphan_refunded')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('canceled')
    expect(await findAttemptByRef('tr_prelegacy')).toMatchObject({ status: 'orphan_refunded', kind: 'reservation', entityId: r.id })
  })

  it('a replay for a payable we DID confirm and that later moved on is `already`, never refunded', async () => {
    const { id, ref } = await startReservation()
    expect((await confirmPaidByRef(ref)).outcome).toBe('confirmed')
    await prisma.reservation.update({ where: { id }, data: { status: 'canceled' } })
    expect((await confirmPaidByRef(ref)).outcome).toBe('already')
    expect(mocks.refund).not.toHaveBeenCalled()
  })

  it('a ref nobody knows is `unknown_ref`', async () => {
    expect(await confirmPaidByRef('vso_0000000000000042')).toEqual({ outcome: 'unknown_ref' })
    expect(mocks.refund).not.toHaveBeenCalled()
  })

  it('the refund dispatcher failing: `orphan_refund_failed`, kept for the sweep; retryOrphanRefunds then succeeds (one email)', async () => {
    const { ids, ref } = await startRental(1)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'canceled' } })
    mocks.refund.mockResolvedValueOnce({ status: 'error', error: 'provider down' })

    const first = await confirmPaidByRef(ref)
    expect(first.outcome).toBe('orphan_refund_failed')
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'orphan_paid', refundError: 'provider down', refundedAt: null })
    expect(refundEmails()).toHaveLength(0)

    const swept = await retryOrphanRefunds({ minAgeMs: 0 })
    expect(swept).toEqual({ attempted: 1, refunded: 1, failed: 0 })
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'orphan_refunded', refundError: null })
    expect(refundEmails()).toHaveLength(1)
    expect(mocks.refund).toHaveBeenCalledTimes(2)
    expect(await retryOrphanRefunds({ minAgeMs: 0 })).toEqual({ attempted: 0, refunded: 0, failed: 0 })
  })

  it('a thrown refund counts as failed too; "already refunded at the provider" counts as success without a second refund', async () => {
    const { ids, ref } = await startRental(1)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'canceled' } })
    mocks.refund.mockRejectedValueOnce(new Error('network'))
    expect((await confirmPaidByRef(ref)).outcome).toBe('orphan_refund_failed')

    mocks.providerPayment.mockResolvedValue({ state: 'refunded', amount: 20.49 })
    expect(await retryOrphanRefunds({ minAgeMs: 0 })).toMatchObject({ refunded: 1 })
    expect(mocks.refund).toHaveBeenCalledTimes(1) // only the first (failed) attempt called the dispatcher
    expect((await findAttemptByRef(ref))?.status).toBe('orphan_refunded')
  })
})

// ─── concurrency ─────────────────────────────────────────────────────────────

describe('confirmPaidByRef — concurrency', () => {
  it('three concurrent confirms: ONE confirmation (one `confirmed`, two `already`), one set of invoices, one email', async () => {
    const { id, ref } = await startReservation()
    const results = await Promise.all([1, 2, 3].map(() => confirmPaidByRef(ref, { providerAmount: 10.49 })))
    expect(results.filter((r) => r.outcome === 'confirmed')).toHaveLength(1)
    expect(results.filter((r) => r.outcome === 'already')).toHaveLength(2)
    expect(await invoiceCount({ reservationId: id, issuerType: 'PARTNER' })).toBe(1)
    expect(await invoiceCount({ reservationId: id, recipientType: 'GUEST' })).toBe(1)
    expect(vi.mocked(sendConfirmationEmail)).toHaveBeenCalledTimes(1)
    expect(mocks.refund).not.toHaveBeenCalled()
  })

  it('three concurrent orphan confirms: ONE provider refund, ONE email', async () => {
    const { ids, ref } = await startRental(1)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'canceled' } })
    const results = await Promise.all([1, 2, 3].map(() => confirmPaidByRef(ref)))
    expect(results.every((r) => r.outcome === 'orphan_refunded' || r.outcome === 'orphan_refunding')).toBe(true)
    expect(results.some((r) => r.outcome === 'orphan_refunded')).toBe(true)
    expect(mocks.refund).toHaveBeenCalledTimes(1)
    expect(refundEmails()).toHaveLength(1)
  })

  it('confirm vs failPaymentByRef: exactly one wins and the state is consistent (3 rounds)', async () => {
    for (let i = 0; i < 3; i++) {
      mocks.refund.mockClear()
      mocks.emails.length = 0
      vi.mocked(sendConfirmationEmail).mockClear()
      const { id, ref } = await startReservation()
      const [c] = await Promise.all([confirmPaidByRef(ref, { providerAmount: 10.49 }), failPaymentByRef(ref)])
      const row = await prisma.reservation.findUniqueOrThrow({ where: { id } })
      const invoices = await invoiceCount({ reservationId: id, issuerType: 'PARTNER' })
      if (row.status === 'complete') {
        // the confirmation won: invoiced, attempt paid, nothing refunded
        expect(c.outcome).toBe('confirmed')
        expect(invoices).toBe(1)
        expect((await findAttemptByRef(ref))?.status).toBe('paid')
        expect(mocks.refund).not.toHaveBeenCalled()
      } else {
        // the failure won: never invoiced, the late payment refunded exactly once
        expect(row.status).toBe('payment_failed')
        expect(invoices).toBe(0)
        expect(c.outcome).toBe('orphan_refunded')
        expect(mocks.refund).toHaveBeenCalledTimes(1)
        expect(refundEmails()).toHaveLength(1)
        expect((await findAttemptByRef(ref))?.status).toBe('orphan_refunded')
      }
    }
  })
})

// ─── fail ────────────────────────────────────────────────────────────────────

describe('failPaymentByRef — only the CURRENT ref of an in-flight payable is acted on', () => {
  const STALE = 'vso_8888888888888888'
  const LIVE = 'vso_7777777777777777'

  /** An extra open attempt for an old ref of the same payable; the payable already points at LIVE. */
  async function staleAttemptFor(kind: 'reservation' | 'order' | 'rental-booking' | 'tab' | 'table-deposit', id: string, ids?: string[]) {
    await closeAttemptByRef((await prisma.paymentAttempt.findFirstOrThrow({ where: { kind, entityId: id } })).ref!, 'superseded')
    const live = await claimAttempt({ provider: 'viva', kind, entityId: id, entityIds: ids, amount: 10 })
    if (live.status !== 'claimed') throw new Error('claim')
    await attachRef(live.attempt.id, LIVE)
    // the stale attempt: a row for an older ref that has no active claim of its own
    await prisma.paymentAttempt.create({
      data: { id: `pa_stale_${kind}`, provider: 'viva', kind, entityId: id, entityIds: ids ?? [id], amount: 10, ref: STALE, status: 'open', activeKey: `stale:${kind}:${id}` },
    })
  }

  it('reservation', async () => {
    const { id } = await startReservation()
    await staleAttemptFor('reservation', id)
    await prisma.reservation.update({ where: { id }, data: { paymentRef: LIVE } })
    expect((await failPaymentByRef(STALE)).outcome).toBe('stale')
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'processing', paymentRef: LIVE })
    expect((await findAttemptByRef(STALE))?.status).toBe('failed')
    expect((await findAttemptByRef(LIVE))?.status).toBe('open')
  })

  it('order', async () => {
    const { id } = await startOrder()
    await staleAttemptFor('order', id)
    await prisma.order.update({ where: { id }, data: { paymentRef: LIVE } })
    expect((await failPaymentByRef(STALE)).outcome).toBe('stale')
    expect(await prisma.order.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'processing', paymentRef: LIVE })
    expect((await findAttemptByRef(LIVE))?.status).toBe('open')
  })

  it('rental group', async () => {
    const { id, ids } = await startRental(2)
    await staleAttemptFor('rental-booking', id, ids)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { paymentRef: LIVE } })
    expect((await failPaymentByRef(STALE)).outcome).toBe('stale')
    const rows = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
    expect(rows.map((b) => [b.status, b.paymentRef])).toEqual([['processing', LIVE], ['processing', LIVE]])
  })

  it('tab', async () => {
    const { id } = await startTab()
    await staleAttemptFor('tab', id)
    await prisma.tableTab.update({ where: { id }, data: { paymentRef: LIVE } })
    expect((await failPaymentByRef(STALE)).outcome).toBe('stale')
    expect(await prisma.tableTab.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'pending_payment', paymentRef: LIVE })
  })

  it('table deposit', async () => {
    const { id } = await startDeposit()
    await staleAttemptFor('table-deposit', id)
    await prisma.tableReservation.update({ where: { id }, data: { paymentRef: LIVE } })
    expect((await failPaymentByRef(STALE)).outcome).toBe('stale')
    expect(await prisma.tableReservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'pending_payment', depositStatus: 'pending', paymentRef: LIVE })
  })
})

describe('failPaymentByRef — the current ref fails: revert, close the attempt, retry works at once', () => {
  it('reservation: payment_failed and the attempt is failed', async () => {
    const { id, ref } = await startReservation()
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('payment_failed')
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'failed', activeKey: null })
    expect((await failPaymentByRef(ref)).outcome).toBe('ignored') // replay
  })

  it('order: payment_failed', async () => {
    const { id, ref } = await startOrder()
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('payment_failed')
  })

  it('online rental: payment_failed (every booking)', async () => {
    const { ids, ref } = await startRental(2)
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect((await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })).map((b) => b.status)).toEqual(['payment_failed', 'payment_failed'])
  })

  it('a staff COLLECT rental reverts to paid-in-cash with ref and fee cleared (the attempt knows it was a collect)', async () => {
    const { ids, ref } = await startRental(2, true)
    expect((await findAttemptByRef(ref))?.collect).toBe(true)
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    const rows = await prisma.rentalBooking.findMany({ where: { id: { in: ids } } })
    expect(rows.map((b) => [b.status, b.paymentRef, b.guestServiceFee])).toEqual([
      ['paid-in-cash', null, null],
      ['paid-in-cash', null, null],
    ])
  })

  it('tab: reopened with ref and fee cleared, and a new claim + checkout succeeds IMMEDIATELY (no busy / grace wait)', async () => {
    const { id, ref, input } = await startTab()
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect(await prisma.tableTab.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'open', paymentRef: null, guestServiceFee: null })
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'failed', activeKey: null })

    expect(await claimTabForPayment(id)).toBe('claimed')
    const again = await createOnlineCheckout(input)
    expect(again.status).toBe('ok')
    if (again.status === 'ok') expect(again.paymentRef).not.toBe(ref)
  })

  it('tab: a failure for a tab that is already paid changes nothing', async () => {
    const { id, ref } = await startTab()
    expect((await confirmPaidByRef(ref)).outcome).toBe('confirmed')
    expect((await failPaymentByRef(ref)).outcome).toBe('ignored')
    expect((await prisma.tableTab.findUniqueOrThrow({ where: { id } })).status).toBe('paid')
  })

  it('table deposit: the ref is cleared, the hold stays pending (reapable) and a retry checkout succeeds', async () => {
    const { id, ref, input } = await startDeposit()
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect(await prisma.tableReservation.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'pending_payment', depositStatus: 'pending', paymentRef: null,
    })
    const again = await createOnlineCheckout(input)
    expect(again.status).toBe('ok')
    if (again.status === 'ok') expect(again.paymentRef).not.toBe(ref)
  })

  it('a failure event for an unknown ref is `unknown_ref`; for a ref only the attempt knows it just closes the attempt', async () => {
    expect((await failPaymentByRef('vso_0000000000000001')).outcome).toBe('unknown_ref')
    const { id, ref } = await startReservation()
    await prisma.reservation.delete({ where: { id } })
    expect((await failPaymentByRef(ref)).outcome).toBe('stale')
    expect((await findAttemptByRef(ref))?.status).toBe('failed')
  })
})

// ─── abandon (cleanup support) ───────────────────────────────────────────────

describe('abandonCheckout — cleanup never deletes money', () => {
  it('an open checkout the provider still shows as pending: closed, attempt `abandoned` with its ref KEPT → deletable; a late payment is then refunded', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockResolvedValue({ state: 'pending', amount: null })
    mocks.closeCheckout.mockResolvedValue('canceled')
    expect(await abandonCheckout('reservation', [id])).toEqual({ [id]: { verdict: 'deletable' } })
    expect(mocks.closeCheckout).toHaveBeenCalledWith(ref, expect.any(String))
    expect(await findAttemptByRef(ref)).toMatchObject({ status: 'abandoned', ref, activeKey: null })

    // cleanup deletes the row; the guest pays anyway (Viva cannot be closed): refunded, not lost.
    await prisma.reservation.delete({ where: { id } })
    expect((await confirmPaidByRef(ref, { providerAmount: 10.49 })).outcome).toBe('orphan_refunded')
    expect(mocks.refund).toHaveBeenCalledTimes(1)
  })

  it('a provider that cannot close the checkout (Viva): still deletable, attempt abandoned', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockResolvedValue({ state: 'pending', amount: null })
    mocks.closeCheckout.mockResolvedValue('unsupported')
    expect((await abandonCheckout('reservation', [id]))[id]!.verdict).toBe('deletable')
    expect((await findAttemptByRef(ref))?.status).toBe('abandoned')
  })

  it('a PAID checkout is never deletable: verdict `paid` with the ref, attempt untouched; confirming it then works', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockResolvedValue({ state: 'paid', amount: 10.49 })
    expect(await abandonCheckout('reservation', [id])).toEqual({ [id]: { verdict: 'paid', paidRef: ref } })
    expect(mocks.closeCheckout).not.toHaveBeenCalled()
    expect((await findAttemptByRef(ref))?.status).toBe('open')
    expect((await confirmPaidByRef(ref, { providerAmount: 10.49 })).outcome).toBe('confirmed')
  })

  it('paid while we tried to close it (Mollie 422 / Stripe session complete): `paid`', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockResolvedValue({ state: 'pending', amount: null })
    mocks.closeCheckout.mockResolvedValue('paid')
    expect(await abandonCheckout('reservation', [id])).toEqual({ [id]: { verdict: 'paid', paidRef: ref } })
  })

  it('terminal non-paid at the provider: attempt `failed`, deletable', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockResolvedValue({ state: 'failed', amount: null })
    expect((await abandonCheckout('reservation', [id]))[id]!.verdict).toBe('deletable')
    expect((await findAttemptByRef(ref))?.status).toBe('failed')
    expect(mocks.closeCheckout).not.toHaveBeenCalled()
  })

  it('a provider error means "do not delete this one now"; never throws', async () => {
    const { id, ref } = await startReservation()
    mocks.providerPayment.mockRejectedValue(new Error('Mollie 500'))
    expect((await abandonCheckout('reservation', [id]))[id]!.verdict).toBe('unknown')
    expect((await findAttemptByRef(ref))?.status).toBe('open')

    mocks.providerPayment.mockResolvedValue({ state: 'pending', amount: null })
    mocks.closeCheckout.mockResolvedValue('error')
    expect((await abandonCheckout('reservation', [id]))[id]!.verdict).toBe('unknown')
    expect((await findAttemptByRef(ref))?.status).toBe('open')
  })

  it('no attempt and no ref → deletable; no attempt but a ref the provider says is paid → paid', async () => {
    const { user, site } = await venue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const none = await createTestReservation(user.id, site.id, [item.id], { status: 'pending', paymentRef: null })
    expect((await abandonCheckout('reservation', [none.id]))[none.id]!.verdict).toBe('deletable')

    const item2 = await createTestInventoryItem(user.id, site.id, { number: 2 })
    const held = await createTestReservation(user.id, site.id, [item2.id], { status: 'processing', paymentRef: 'tr_preledger' })
    mocks.providerPayment.mockResolvedValue({ state: 'paid', amount: null })
    expect(await abandonCheckout('reservation', [held.id])).toEqual({ [held.id]: { verdict: 'paid', paidRef: 'tr_preledger' } })
  })

  it('a checkout being created right now (young `creating`, no ref) is `unknown`', async () => {
    const { user, site } = await venue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const r = await createTestReservation(user.id, site.id, [item.id], { status: 'pending', paymentRef: null })
    await claimAttempt({ provider: 'viva', kind: 'reservation', entityId: r.id, amount: 10 })
    expect((await abandonCheckout('reservation', [r.id]))[r.id]!.verdict).toBe('unknown')
  })

  it('table deposits use the same contract', async () => {
    const { id, ref } = await startDeposit()
    mocks.providerPayment.mockResolvedValue({ state: 'pending', amount: null })
    expect((await abandonCheckout('table-deposit', [id]))[id]!.verdict).toBe('deletable')
    expect((await findAttemptByRef(ref))?.status).toBe('abandoned')
  })
})

// ─── sweep + provider-initiated refunds ──────────────────────────────────────

describe('sweep support', () => {
  it('listStaleAttempts: open/creating only, older than the cutoff, oldest first, bounded', async () => {
    const a = await startReservation()
    const b = await startOrder()
    const c = await startRental(1)
    await prisma.paymentAttempt.update({ where: { ref: a.ref }, data: { updatedAt: new Date(Date.now() - 60 * 60 * 1000) } })
    await prisma.paymentAttempt.update({ where: { ref: b.ref }, data: { updatedAt: new Date(Date.now() - 30 * 60 * 1000) } })
    await closeAttemptByRef(c.ref, 'failed')
    const rows = await listStaleAttempts({ olderThanMs: 10 * 60 * 1000, take: 10 })
    expect(rows.map((r) => r.ref)).toEqual([a.ref, b.ref])
    expect((await listStaleAttempts({ olderThanMs: 10 * 60 * 1000, take: 1 })).map((r) => r.ref)).toEqual([a.ref])
    expect(await listStaleAttempts({ olderThanMs: 10 * 60 * 1000, take: 10, siteId: 'csomeothersite00000000000' })).toEqual([])
  })

  it('reconcileAttempt drives confirm / fail / pending from the provider state', async () => {
    const a = await startReservation()
    const b = await startOrder()
    const c = await startRental(1)
    mocks.providerPayment.mockImplementation(async (ref: string) =>
      ref === a.ref ? { state: 'paid', amount: 10.49 } : ref === b.ref ? { state: 'failed', amount: null } : { state: 'pending', amount: null })
    const get = (ref: string) => prisma.paymentAttempt.findUniqueOrThrow({ where: { ref } })
    expect((await reconcileAttempt(await get(a.ref))).action).toBe('confirmed')
    expect((await reconcileAttempt(await get(b.ref))).action).toBe('failed')
    expect((await reconcileAttempt(await get(c.ref))).action).toBe('pending')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('complete')
    expect((await prisma.order.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('payment_failed')
  })

  it('reconcileAttempt: a provider error is `error` and changes nothing', async () => {
    const a = await startReservation()
    mocks.providerPayment.mockRejectedValue(new Error('boom'))
    expect((await reconcileAttempt(await prisma.paymentAttempt.findUniqueOrThrow({ where: { ref: a.ref } }))).action).toBe('error')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('processing')
  })

  it('reconcileAttempt releases a dead `creating` claim and reopens a wedged tab', async () => {
    const { user, partner, site } = await venue('food-and-beverage', 14)
    const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
    const table = await createTestTable(restaurant.id)
    const tab = await createTestTableTab(table.id, site.id, { restaurantId: restaurant.id })
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const claim = await claimAttempt({ provider: 'viva', kind: 'tab', entityId: tab.id, amount: 10 })
    if (claim.status !== 'claimed') throw new Error('claim')
    await prisma.paymentAttempt.update({ where: { id: claim.attempt.id }, data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } })
    expect((await reconcileAttempt(await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: claim.attempt.id } }))).action).toBe('released')
    expect((await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })).status).toBe('open')
    expect(user.id).toBeTruthy()
  })
})

describe('settleRefundedByRef — provider-initiated refunds (G15)', () => {
  it('credits the guest fee once (idempotent) and stamps the attempt', async () => {
    const { id, ref } = await startReservation()
    await confirmPaidByRef(ref)
    expect(await invoiceCount({ reservationId: id, recipientType: 'GUEST', totalAmount: { lt: 0 } })).toBe(0)

    expect(await settleRefundedByRef(ref)).toEqual({ settled: true })
    expect(await settleRefundedByRef(ref)).toEqual({ settled: true })
    const notes = await prisma.invoice.findMany({ where: { reservationId: id, recipientType: 'GUEST', totalAmount: { lt: 0 } } })
    expect(notes).toHaveLength(1)
    expect(notes[0]!.totalAmount).toBe(-FEE)
    const attempt = await findAttemptByRef(ref)
    expect(attempt?.refundedAt).toBeInstanceOf(Date)
    expect(attempt?.feeSettledAt).toBeInstanceOf(Date)
  })

  it('an unknown ref neither throws nor stamps anything', async () => {
    expect(await settleRefundedByRef('vso_0000000000000099')).toEqual({ settled: false })
  })
})

// ─── G19: the status write inside processConfirmed* is a compare-and-set ─────

describe('processConfirmed* never overwrite a payable that left the payment flow (G19)', () => {
  it('reservation canceled meanwhile: no invoices, no email, status stays canceled, returns false', async () => {
    const { id } = await startReservation()
    await prisma.reservation.update({ where: { id }, data: { status: 'canceled' } })
    expect(await processConfirmedReservation(id)).toBe(false)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).status).toBe('canceled')
    expect(await invoiceCount({ reservationId: id })).toBe(0)
    expect(vi.mocked(sendConfirmationEmail)).not.toHaveBeenCalled()
  })

  it('order payment_failed meanwhile', async () => {
    const { id, ref } = await startOrder()
    await prisma.order.update({ where: { id }, data: { status: 'payment_failed' } })
    expect(await processConfirmedOrder(id)).toBe(false)
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('payment_failed')
    expect(await invoiceCount({ orderId: id })).toBe(0)
    expect((await findAttemptByRef(ref))?.status).toBe('open') // a refused confirm must not mark the attempt paid
  })

  it('rental group with one booking canceled: nothing is written for the group (rolled back)', async () => {
    const { ids, ref } = await startRental(2)
    await prisma.rentalBooking.update({ where: { id: ids[1]! }, data: { status: 'canceled' } })
    expect(await processConfirmedRentalBooking(ref)).toBe(false)
    expect((await prisma.rentalBooking.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })).map((b) => b.status).sort()).toEqual(['canceled', 'processing'])
    expect(await invoiceCount({ paymentRef: ref })).toBe(0)
  })

  it('tab reopened meanwhile (status open): not paid by a late confirm of the old payment', async () => {
    const { id } = await startTab()
    await prisma.tableTab.update({ where: { id }, data: { status: 'discarded' } })
    expect(await processConfirmedTabPayment(id)).toBe(false)
    expect((await prisma.tableTab.findUniqueOrThrow({ where: { id } })).status).toBe('discarded')
    expect(await invoiceCount({ tableTabId: id })).toBe(0)
  })

  it('the confirming call reports true exactly once', async () => {
    const { id } = await startReservation()
    expect(await processConfirmedReservation(id)).toBe(true)
    expect(await processConfirmedReservation(id)).toBe(false)
  })
})
