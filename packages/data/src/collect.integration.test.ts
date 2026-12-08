/**
 * Staff "collect by QR" on a STRIPE venue (track 028 parity with Mollie) - real sunbnb_test DB,
 * real machine, real attempt ledger and invoicing. Only the Stripe SDK client is faked (a stateful
 * Checkout Session store), so session create / retrieve / expire and every reverify path run for
 * real on a `stripe_cs_` ref.
 *
 * Each test fails when the bug it names exists:
 *   - the QR leg still creating a Mollie payment on a Stripe venue (ref prefix, no session);
 *   - a Stripe paid / failed / abandoned collect not ending complete / unsettled cash;
 *   - a late outcome of an OLD ref wiping a NEWER attempt;
 *   - a rental collect hand-reverting to payment_failed, or abandon leaving the session payable.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

const m = vi.hoisted(() => {
  type Sess = { id: string; status: 'open' | 'complete' | 'expired'; paid: boolean; params: any; account: string }
  return {
    sessions: new Map<string, Sess>(),
    seq: 0,
    createError: null as Error | null,
    expireCalls: [] as Array<{ id: string; account: string }>,
  }
})

vi.mock('./email', () => ({ sendEmail: vi.fn().mockResolvedValue({ id: 'mock-email' }) }))
vi.mock('./reservation-emails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reservation-emails')>()),
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./stripe/client', () => ({
  getStripeClient: () => { throw new Error('unused') },
  getStripeConnectClient: () => ({
    checkout: {
      sessions: {
        create: async (params: any, opts: { stripeAccount: string }) => {
          if (m.createError) throw m.createError
          const id = `cs_test_${++m.seq}`
          m.sessions.set(id, { id, status: 'open', paid: false, params, account: opts.stripeAccount })
          return { id, url: `https://checkout.stripe.test/${id}` }
        },
        retrieve: async (id: string) => {
          const s = m.sessions.get(id)!
          const paid = s.status === 'complete' && s.paid
          return {
            id,
            status: s.status,
            payment_status: s.paid ? 'paid' : 'unpaid',
            amount_total: Math.round(
              s.params.line_items.reduce((t: number, l: any) => t + l.price_data.unit_amount * l.quantity, 0),
            ),
            payment_intent: { id: `pi_${id}`, status: paid ? 'succeeded' : 'requires_payment_method', latest_charge: paid ? { id: `ch_${id}`, refunded: false } : null },
            metadata: s.params.metadata,
          }
        },
        expire: async (id: string, _p: unknown, opts: { stripeAccount: string }) => {
          m.expireCalls.push({ id, account: opts.stripeAccount })
          const s = m.sessions.get(id)!
          if (s.status === 'open') s.status = 'expired'
          return {}
        },
      },
    },
  }),
}))

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestSettings, createTestServiceFee,
  createTestInventoryItem, createTestReservation, createTestRentalItem, createTestRentalBooking,
  createTestSubscription, resetCounter,
} from './test/fixtures'
import { applyTransition } from './reservation-machine-apply'
import { reverifyAndFinalizeReservation } from './reservation-payment'
import { confirmPaidByRef, failPaymentByRef } from './payment-confirm'
import { findAttemptByRef } from './payment-attempt'
import { siteDayBounds } from './site-day'
import {
  collectProviderForSite, startRentalCollect, reverifyCollectingRentalGroup, abandonRentalCollect,
} from './collect'

const HELSINKI = { latitude: 60.1699, longitude: 24.9384 }
const ACCT = 'acct_collect'
const FEE = 0.49

let user: Awaited<ReturnType<typeof createTestUser>>
let site: Awaited<ReturnType<typeof createTestSite>>

async function setup(partner: Record<string, unknown> = { stripeConnectAccountId: ACCT, stripeConnectChargesEnabled: true }) {
  user = await createTestUser()
  const pa = await createTestPartnerAccount(user.id, partner)
  await createTestSubscription(pa.userId, 'PRO')
  site = await createTestSite(user.id, { type: 'paid', price: 10, paymentProvider: 'stripe' })
  const settings = await createTestSettings()
  for (const serviceCode of ['sunbed-rental', 'equipment-rental']) {
    await createTestServiceFee(settings.id, { serviceCode, chargeType: 'fixed', feeAmount: FEE, percentage: null })
  }
}

beforeEach(async () => {
  await cleanDatabase()
  resetCounter()
  m.sessions.clear()
  m.seq = 0
  m.createError = null
  m.expireCalls.length = 0
  await setup()
})
afterAll(disconnectDatabase)

async function walkIn() {
  const { start, end } = siteDayBounds(HELSINKI)
  const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
  return createTestReservation(user.id, site.id, [item.id], {
    status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(),
    paymentRef: null, paymentAmount: 10, from: start, to: end,
  })
}
const reload = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
const collectOpts = {
  collect: {
    buildRedirectUrl: (anonId: string) => `https://app.test/payment/complete?reservationId=r&anonId=${anonId}`,
    // Mollie-only; must be ignored on a Stripe venue.
    webhookUrl: 'https://app.test/api/webhooks/mollie',
  },
}
async function startCollect() {
  const r = await walkIn()
  const res = await applyTransition(r.id, 'collect.start', collectOpts)
  return { r, res }
}
const markPaid = (ref: string) => {
  const s = m.sessions.get(ref.replace('stripe_cs_', ''))!
  s.status = 'complete'
  s.paid = true
}
const markExpired = (ref: string) => { m.sessions.get(ref.replace('stripe_cs_', ''))!.status = 'expired' }

describe('sunbed collect.start on a Stripe venue', () => {
  it('creates a Stripe Checkout Session on the connected account, not a Mollie payment', async () => {
    expect(await collectProviderForSite(site.id)).toBe('stripe')
    const { r, res } = await startCollect()
    expect(res.outcome).toBe('applied')
    if (res.outcome === 'applied') {
      expect(res.data).toMatchObject({
        amount: 10, guestServiceFee: FEE, guestTotal: 10.49,
        checkoutUrl: 'https://checkout.stripe.test/cs_test_1', provider: 'stripe',
      })
    }
    const after = await reload(r.id)
    expect(after.paymentRef).toBe('stripe_cs_cs_test_1')
    expect(after.status).toBe('processing')
    expect(after.guestServiceFee).toBe(FEE) // snapshot written with the ref
    expect(after.paymentAmount).toBe(10) // still the venue amount (DB, never client)
    expect(after.anonId).toBeTruthy() // capability for the guest's phone
    expect(after.operationalStatus).toBe('walked-in') // the bed never frees

    const s = m.sessions.get('cs_test_1')!
    expect(s.account).toBe(ACCT) // direct charge on the connected account
    expect(s.params.metadata).toMatchObject({ type: 'reservation', entityId: r.id, collect: '1' })
    expect(s.params.line_items.map((l: any) => l.price_data.unit_amount)).toEqual([1000, 49]) // venue price + fee line
    expect(s.params.payment_intent_data.application_fee_amount).toBe(49 + 41) // fee + processing pass-through on 10.49
    expect(s.params.success_url).toContain('anonId=') // the minted anonId is in the guest redirect

    const attempt = await findAttemptByRef('stripe_cs_cs_test_1')
    expect(attempt).toMatchObject({ provider: 'stripe', kind: 'reservation', entityId: r.id, collect: true, status: 'open' })
  })

  it('works without any webhook URL (only Mollie needs one)', async () => {
    const r = await walkIn()
    const res = await applyTransition(r.id, 'collect.start', {
      collect: { buildRedirectUrl: () => 'https://app.test/done' },
    })
    expect(res.outcome).toBe('applied')
    expect((await reload(r.id)).paymentRef).toBe('stripe_cs_cs_test_1')
  })

  it('a Stripe failure REVERTS to the unsettled cash walk-in (never payment_failed) and strands nothing', async () => {
    m.createError = new Error('stripe down')
    const { r, res } = await startCollect()
    expect(res).toMatchObject({ outcome: 'effect-failed', event: 'collect.start' })
    const after = await reload(r.id)
    expect(after.status).toBe('paid-in-cash')
    expect(after.paymentRef).toBeNull()
    expect(after.guestServiceFee).toBeNull()
    expect(after.operationalStatus).toBe('walked-in')
    // the claim is released so staff can simply try again
    m.createError = null
    expect((await applyTransition(r.id, 'collect.start', collectOpts)).outcome).toBe('applied')
  })

  it('an unconnected venue is refused before any provider call and stays a cash walk-in', async () => {
    await cleanDatabase()
    await setup({ stripeConnectAccountId: null, stripeConnectChargesEnabled: false })
    const { r, res } = await startCollect()
    expect(res.outcome).toBe('effect-failed')
    expect((await reload(r.id)).status).toBe('paid-in-cash')
    expect(m.sessions.size).toBe(0)
  })

  it('Mollie behaviour is unchanged: a Mollie venue still goes to Mollie, and without a webhook URL fails before writing', async () => {
    await prisma.site.update({ where: { id: site.id }, data: { paymentProvider: 'mollie' } })
    expect(await collectProviderForSite(site.id)).toBe('mollie')
    const { r, res } = await startCollect() // webhookUrl supplied, but the partner has no Mollie token
    expect(res).toMatchObject({ outcome: 'effect-failed' })
    expect(m.sessions.size).toBe(0) // never touched Stripe
    expect((await reload(r.id)).status).toBe('paid-in-cash')

    const r2 = await walkIn()
    const noUrl = await applyTransition(r2.id, 'collect.start', { collect: { buildRedirectUrl: () => 'https://x' } })
    expect(noUrl).toMatchObject({ outcome: 'effect-failed', error: 'redirect/webhook URL not configured' })
    expect((await reload(r2.id)).status).toBe('paid-in-cash')
  })
})

describe('sunbed collect outcomes on a stripe_cs_ ref', () => {
  it('paid (poll fallback) -> complete with PARTNER + GUEST fee + Stripe processing pass-through invoices', async () => {
    const { r } = await startCollect()
    const ref = (await reload(r.id)).paymentRef!
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('pending') // session still open
    markPaid(ref)
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('complete')
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('complete') // idempotent replay

    const after = await reload(r.id)
    expect(after.status).toBe('complete')
    const invoices = await prisma.invoice.findMany({ where: { reservationId: r.id }, orderBy: { createdAt: 'asc' } })
    const partner = invoices.filter((i) => i.issuerType === 'PARTNER')
    const guestFee = invoices.filter((i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST')
    const processing = invoices.filter((i) => i.issuerType === 'PLATFORM' && i.recipientType === null && i.processingFee != null)
    expect(partner).toHaveLength(1)
    expect(partner[0]!.totalAmount).toBe(10)
    expect(guestFee).toHaveLength(1)
    expect(guestFee[0]!.totalAmount).toBe(FEE)
    expect(processing).toHaveLength(1)
    expect(processing[0]!.processingFee).toBe(0.41) // round(10.49 * 1.5% + 0.25)
    expect(invoices).toHaveLength(3)
    expect((await findAttemptByRef(ref))!.status).toBe('paid')
  })

  it('paid (webhook path) -> confirmPaidByRef confirms once, a replay is a no-op', async () => {
    const { r } = await startCollect()
    const ref = (await reload(r.id)).paymentRef!
    markPaid(ref)
    expect((await confirmPaidByRef(ref, { providerAmount: 10.49 })).outcome).toBe('confirmed')
    expect((await confirmPaidByRef(ref, { providerAmount: 10.49 })).outcome).toBe('already')
    expect((await reload(r.id)).status).toBe('complete')
    expect(await prisma.invoice.count({ where: { reservationId: r.id } })).toBe(3)
  })

  it('failed / expired (webhook) -> back to unsettled cash walk-in, attempt closed', async () => {
    const { r } = await startCollect()
    const ref = (await reload(r.id)).paymentRef!
    markExpired(ref)
    expect(await failPaymentByRef(ref)).toMatchObject({ outcome: 'failed', kind: 'reservation', entityId: r.id })
    const after = await reload(r.id)
    expect(after).toMatchObject({ status: 'paid-in-cash', paymentRef: null, guestServiceFee: null, operationalStatus: 'walked-in' })
    expect((await findAttemptByRef(ref))!.status).toBe('failed')
    // staff can collect again at once
    expect((await applyTransition(r.id, 'collect.start', collectOpts)).outcome).toBe('applied')
  })

  it('failed (poll) -> reverify says failed, machine pay.fail bound to the verified ref reverts to cash', async () => {
    const { r } = await startCollect()
    const ref = (await reload(r.id)).paymentRef!
    markExpired(ref)
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('failed')
    expect((await applyTransition(r.id, 'pay.fail', { ref })).outcome).toBe('applied')
    expect(await reload(r.id)).toMatchObject({ status: 'paid-in-cash', paymentRef: null })
  })

  it('STALE ref: a late failure of an old attempt never wipes the newer one', async () => {
    const { r } = await startCollect()
    const oldRef = (await reload(r.id)).paymentRef!
    expect((await applyTransition(r.id, 'collect.abandon')).outcome).toBe('applied')
    expect((await applyTransition(r.id, 'collect.start', collectOpts)).outcome).toBe('applied')
    const newRef = (await reload(r.id)).paymentRef!
    expect(newRef).not.toBe(oldRef)

    markExpired(oldRef)
    expect(await applyTransition(r.id, 'pay.fail', { ref: oldRef })).toMatchObject({ outcome: 'rejected', reason: 'stale ref' })
    expect((await failPaymentByRef(oldRef)).outcome).not.toBe('failed')
    const after = await reload(r.id)
    expect(after.status).toBe('processing')
    expect(after.paymentRef).toBe(newRef)
    expect(after.guestServiceFee).toBe(FEE)
    expect((await findAttemptByRef(newRef))!.status).toBe('open')
  })

  it('abandon closes (expires) the Checkout Session on the connected account and reverts to cash', async () => {
    const { r } = await startCollect()
    const ref = (await reload(r.id)).paymentRef!
    const res = await applyTransition(r.id, 'collect.abandon')
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'cash' } })
    expect(m.expireCalls).toEqual([{ id: 'cs_test_1', account: ACCT }])
    expect(m.sessions.get('cs_test_1')!.status).toBe('expired') // the guest can no longer pay it
    expect(await reload(r.id)).toMatchObject({ status: 'paid-in-cash', paymentRef: null, guestServiceFee: null, operationalStatus: 'walked-in' })
    expect((await findAttemptByRef(ref))!.status).toBe('abandoned')
  })

  it('abandon while the guest has already paid finalizes as complete (no revert)', async () => {
    const { r } = await startCollect()
    markPaid((await reload(r.id)).paymentRef!)
    const res = await applyTransition(r.id, 'collect.abandon')
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'complete' } })
    expect((await reload(r.id)).status).toBe('complete')
    expect(m.expireCalls).toHaveLength(0)
  })
})

// ─── Rentals ────────────────────────────────────────────────────────────────

async function rentalGroup(n = 2) {
  const item = await createTestRentalItem(site.id, { name: 'Board' })
  const out = []
  for (let i = 0; i < n; i++) {
    out.push(await createTestRentalBooking(user.id, site.id, item.id, {
      status: 'paid-in-cash', paymentRef: null, paymentAmount: 10, totalPrice: 10,
    }))
  }
  return out
}
const groupRows = (ids: string[]) => prisma.rentalBooking.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
const startRental = async (ids: string[], extra: Record<string, unknown> = {}) =>
  startRentalCollect({
    siteId: site.id, bookingIds: ids,
    buildRedirectUrl: (a) => `https://app.test/payment/complete/rental?rentalBookingId=${ids[0]}&anonId=${a}`,
    consumerAppUrl: 'https://app.test',
    ...extra,
  })

describe('rental-group collect on a Stripe venue', () => {
  it('startRentalCollect: one session for the whole group, same ref on every booking, fee on the anchor only', async () => {
    const bookings = await rentalGroup(2)
    const ids = bookings.map((b) => b.id)
    const res = await startRental(ids)
    expect(res).toMatchObject({
      status: 'ok', amount: 20, guestServiceFee: FEE, guestTotal: 20.49,
      provider: 'stripe', paymentRef: 'stripe_cs_cs_test_1', checkoutUrl: 'https://checkout.stripe.test/cs_test_1', bookingId: ids[0],
    })
    const rows = await groupRows(ids)
    expect(rows.every((b) => b.status === 'processing' && b.paymentRef === 'stripe_cs_cs_test_1' && b.anonId)).toBe(true)
    expect(rows.reduce((s, b) => s + (b.guestServiceFee ?? 0), 0)).toBeCloseTo(FEE, 10)
    expect(rows.filter((b) => b.guestServiceFee != null).map((b) => b.id)).toEqual([[...ids].sort()[0]])
    expect(m.sessions.get('cs_test_1')!.params.metadata).toMatchObject({ type: 'rental-booking', collect: '1' })
    expect(await findAttemptByRef('stripe_cs_cs_test_1')).toMatchObject({ kind: 'rental-booking', collect: true, status: 'open' })
  })

  it('start failure reverts the WHOLE group to cash (never payment_failed); in a wrong state / site it is refused untouched', async () => {
    const bookings = await rentalGroup(2)
    const ids = bookings.map((b) => b.id)
    m.createError = new Error('stripe down')
    expect(await startRental(ids)).toMatchObject({ status: 'error', reason: 'failed' })
    expect((await groupRows(ids)).every((b) => b.status === 'paid-in-cash' && b.paymentRef === null && b.guestServiceFee === null)).toBe(true)

    m.createError = null
    expect((await startRental(ids)).status).toBe('ok') // retry works at once
    expect(await startRental(ids)).toMatchObject({ status: 'error', reason: 'bad_state' }) // already collecting: refused, untouched
    expect((await groupRows(ids)).every((b) => b.status === 'processing')).toBe(true)

    const other = await createTestSite(user.id, { type: 'paid' })
    expect(await startRentalCollect({ siteId: other.id, bookingIds: ids })).toMatchObject({ status: 'error', reason: 'wrong_site' })
  })

  it('demo mode stamps a pi_demo_ ref with the guest-fee snapshot and never touches Stripe', async () => {
    const ids = (await rentalGroup(1)).map((b) => b.id)
    const res = await startRentalCollect({ siteId: site.id, bookingIds: ids, demo: true })
    expect(res).toMatchObject({ status: 'ok', demo: true, provider: 'demo', amount: 10, guestServiceFee: FEE })
    expect(m.sessions.size).toBe(0)
    expect((await groupRows(ids))[0]).toMatchObject({ status: 'processing', guestServiceFee: FEE })
  })

  it('reverify: pending writes nothing; paid -> complete with invoices; replay stays complete', async () => {
    const ids = (await rentalGroup(2)).map((b) => b.id)
    const { paymentRef } = (await startRental(ids)) as { paymentRef: string }
    expect(await reverifyCollectingRentalGroup(ids[0]!, paymentRef)).toBe('pending')
    expect((await groupRows(ids)).every((b) => b.status === 'processing')).toBe(true)

    markPaid(paymentRef)
    expect(await reverifyCollectingRentalGroup(ids[0]!, paymentRef)).toBe('complete')
    expect((await groupRows(ids)).every((b) => b.status === 'complete')).toBe(true)
    const invoices = await prisma.invoice.findMany({ where: { paymentRef } })
    expect(invoices.filter((i) => i.issuerType === 'PARTNER')).toHaveLength(1)
    expect(invoices.filter((i) => i.recipientType === 'GUEST')).toHaveLength(1)
    expect(invoices.find((i) => i.processingFee != null)?.processingFee).toBe(0.56) // round(20.49 * 1.5% + 0.25)
    expect(await reverifyCollectingRentalGroup(ids[0]!, paymentRef)).toBe('complete') // idempotent replay
    expect(await prisma.invoice.count({ where: { paymentRef } })).toBe(invoices.length)
  })

  it('reverify: failed -> the whole group back to cash, bound to the ref; a stale ref is a no-op', async () => {
    const ids = (await rentalGroup(2)).map((b) => b.id)
    const { paymentRef } = (await startRental(ids)) as { paymentRef: string }
    expect(await reverifyCollectingRentalGroup(ids[0]!, 'stripe_cs_cs_test_OLD')).toBe('changed')
    expect((await groupRows(ids)).every((b) => b.status === 'processing' && b.paymentRef === paymentRef)).toBe(true)

    markExpired(paymentRef)
    expect(await reverifyCollectingRentalGroup(ids[0]!, paymentRef)).toBe('reverted')
    expect((await groupRows(ids)).every((b) => b.status === 'paid-in-cash' && b.paymentRef === null && b.guestServiceFee === null)).toBe(true)
    expect((await findAttemptByRef(paymentRef))!.status).toBe('failed')
  })

  it('a late failure of an OLD rental attempt cannot wipe the newer collect', async () => {
    const ids = (await rentalGroup(2)).map((b) => b.id)
    const first = (await startRental(ids)) as { paymentRef: string }
    expect((await abandonRentalCollect(ids[0]!)).status).toBe('ok')
    const second = (await startRental(ids)) as { paymentRef: string }
    expect(second.paymentRef).not.toBe(first.paymentRef)

    expect(await reverifyCollectingRentalGroup(ids[0]!, first.paymentRef)).toBe('changed')
    await failPaymentByRef(first.paymentRef)
    const rows = await groupRows(ids)
    expect(rows.every((b) => b.status === 'processing' && b.paymentRef === second.paymentRef)).toBe(true)
  })

  it('webhook paths: confirmPaidByRef completes the group; failPaymentByRef reverts a collect to cash', async () => {
    const a = (await rentalGroup(2)).map((b) => b.id)
    const refA = ((await startRental(a)) as { paymentRef: string }).paymentRef
    markPaid(refA)
    expect((await confirmPaidByRef(refA, { providerAmount: 20.49 })).outcome).toBe('confirmed')
    expect((await groupRows(a)).every((b) => b.status === 'complete')).toBe(true)

    const b = (await rentalGroup(1)).map((x) => x.id)
    const refB = ((await startRental(b)) as { paymentRef: string }).paymentRef
    markExpired(refB)
    expect((await failPaymentByRef(refB)).outcome).toBe('failed')
    expect((await groupRows(b))[0]).toMatchObject({ status: 'paid-in-cash', paymentRef: null })
  })

  it('abandon expires the Checkout Session, reverts the whole group to cash, and is idempotent', async () => {
    const ids = (await rentalGroup(2)).map((b) => b.id)
    const { paymentRef } = (await startRental(ids)) as { paymentRef: string }
    expect(await abandonRentalCollect(ids[1]!)).toEqual({ status: 'ok', paymentStatus: 'cash' })
    expect(m.expireCalls).toEqual([{ id: 'cs_test_1', account: ACCT }])
    expect(m.sessions.get('cs_test_1')!.status).toBe('expired')
    expect((await groupRows(ids)).every((b) => b.status === 'paid-in-cash' && b.paymentRef === null && b.guestServiceFee === null)).toBe(true)
    expect((await findAttemptByRef(paymentRef))!.status).toBe('abandoned')
    expect(await abandonRentalCollect(ids[1]!)).toEqual({ status: 'ok', paymentStatus: 'cash' }) // replay: no-op
    expect(m.expireCalls).toHaveLength(1)
  })

  it('abandon after the guest already paid finalizes complete instead of reverting', async () => {
    const ids = (await rentalGroup(2)).map((b) => b.id)
    markPaid(((await startRental(ids)) as { paymentRef: string }).paymentRef)
    expect(await abandonRentalCollect(ids[0]!)).toEqual({ status: 'ok', paymentStatus: 'complete' })
    expect((await groupRows(ids)).every((b) => b.status === 'complete')).toBe(true)
    expect(m.expireCalls).toHaveLength(0)
  })
})
