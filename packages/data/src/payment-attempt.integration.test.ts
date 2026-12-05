/**
 * PaymentAttempt ledger + atomic checkout claim (track 036, M1 / M3), real DB.
 *
 * What these pin (each fails when the bug it names exists):
 *   - G2: concurrent creates mint ONE provider payment and every caller gets the same checkout
 *     (Viva online, Mollie reservation, Mollie rental group);
 *   - the claim self-heals: a crashed `creating` claim and a dead `open` attempt never block a
 *     legitimate retry, for every payable kind's real retry path;
 *   - closeAttemptByRef is idempotent and never downgrades `paid` / `orphan_refunded`;
 *   - a confirmed payable marks its attempt `paid`;
 *   - G3: a stale-ref `pay.fail` is rejected and leaves the live payment alone;
 *   - M3: the terminal write-ahead — the ref + attempt exist BEFORE the sale, and a failed sale
 *     reverts and releases.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'

vi.mock('./email', () => ({ sendEmail: vi.fn().mockResolvedValue({ id: 'mock-email' }) }))
vi.mock('./reservation-emails', () => ({ sendConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./mollie-tokens', () => ({ getValidMollieToken: vi.fn().mockResolvedValue('access_tok') }))

const viva = vi.hoisted(() => ({
  orders: 0,
  sales: [] as Array<{ sessionId: string }>,
  failSale: false,
  /** What the DB said at the moment the terminal was told to take the card. */
  atSale: null as null | { ref: string | null; status: string; attemptRef: string | null; attemptStatus: string | null },
}))

vi.mock('./viva', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./viva')>()
  const checkout = actual.createStubVivaCheckoutClient()
  const terminal = actual.createStubVivaClient()
  const { default: prisma } = await import('../index')
  return {
    ...actual,
    getVivaCheckoutClient: () => ({
      ...checkout,
      createOrder: async (req: Parameters<typeof checkout.createOrder>[0]) => {
        viva.orders++
        await new Promise((r) => setTimeout(r, 120)) // keep the winner `creating` while the loser arrives
        return checkout.createOrder(req)
      },
    }),
    getVivaClient: () => ({
      ...terminal,
      createSale: async (req: Parameters<typeof terminal.createSale>[0]) => {
        const row = await prisma.reservation.findFirst({ where: { id: req.merchantReference } })
        const attempt = row?.paymentRef ? await prisma.paymentAttempt.findUnique({ where: { ref: row.paymentRef } }) : null
        viva.atSale = {
          ref: row?.paymentRef ?? null,
          status: row?.status ?? 'missing',
          attemptRef: attempt?.ref ?? null,
          attemptStatus: attempt?.status ?? null,
        }
        viva.sales.push({ sessionId: req.sessionId })
        if (viva.failSale) throw new Error('terminal offline')
        return terminal.createSale(req)
      },
    }),
  }
})

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestSettings, createTestServiceFee,
  createTestInventoryItem, createTestReservation, createTestRentalItem, createTestRentalBooking,
  createTestProduct, createTestOrder, createTestOrderItem, createTestRestaurant, createTestTable,
  createTestTableTab, createTestTableReservation, createTestVivaTerminal, createTestSubscription,
  resetCounter,
} from './test/fixtures'
import {
  STALE_CLAIM_MS, RECORD_GRACE_MS,
  claimAttempt, attachRef, releaseAttempt, closeAttemptByRef, findAttemptByRef,
  findActiveAttempt, isCurrentRef, deadReason, activeKeyFor, rentalGroupAnchor,
  type AttemptKind,
} from './payment-attempt'
import { createOnlineCheckout, claimTabForPayment, releaseTabClaim, type CheckoutInput } from './checkout'
import { createReservationMolliePayment } from './reservation-payment'
import { createRentalBookingMolliePayment } from './rental-payment'
import {
  processConfirmedReservation, processConfirmedRentalBooking, processConfirmedOrder,
  processConfirmedTabPayment,
} from './payment'
import { applyTransition } from './reservation-machine-apply'
import { checkoutStubState, stubState } from './viva'
import { siteDayBounds } from './site-day'

const OPTS = { redirectUrl: 'https://x/r', webhookUrl: 'https://x/w' }
const HELSINKI = { latitude: 60.1699, longitude: 24.9384 }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  resetCounter()
  viva.orders = 0
  viva.sales.length = 0
  viva.failSale = false
  viva.atSale = null
  checkoutStubState.reset()
  stubState.reset()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
afterAll(async () => {
  await disconnectDatabase()
})

// ─── fixtures ────────────────────────────────────────────────────────────────

async function vivaVenue(serviceCode: string, vat = 21) {
  const user = await createTestUser()
  const partner = await createTestPartnerAccount(user.id, {
    vivaMerchantId: 'merchant_1', vivaVerificationStatus: 'verified', paymentProvider: 'viva',
    mollieAccessToken: 'tok', mollieProfileId: 'pfl_1',
  })
  await createTestSubscription(partner.userId, 'PRO')
  const site = await createTestSite(user.id, { type: 'paid', price: 10, vat, rentalVat: vat, paymentProvider: 'viva' })
  const settings = await createTestSettings()
  await createTestServiceFee(settings.id, { serviceCode, chargeType: 'fixed', feeAmount: 0.49, percentage: null })
  return { user, partner, site }
}

async function vivaReservation() {
  const { user, partner, site } = await vivaVenue('sunbed-rental')
  const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
  const res = await createTestReservation(user.id, site.id, [item.id], { status: 'pending', paymentAmount: 10, paymentRef: null })
  const input: CheckoutInput = { kind: 'reservation', reservationId: res.id, provider: 'viva', ...OPTS }
  return { user, partner, site, res, input }
}

async function rentalGroup(n = 2) {
  const { user, partner, site } = await vivaVenue('equipment-rental')
  const item = await createTestRentalItem(site.id)
  const ids: string[] = []
  for (let i = 0; i < n; i++) {
    const b = await createTestRentalBooking(user.id, site.id, item.id, { paymentAmount: 10, status: 'pending', paymentRef: null })
    ids.push(b.id)
  }
  return { user, partner, site, ids }
}

async function tabFixture() {
  const { user, partner, site } = await vivaVenue('food-and-beverage', 14)
  const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
  const table = await createTestTable(restaurant.id)
  const tab = await createTestTableTab(table.id, site.id, { restaurantId: restaurant.id })
  const product = await createTestProduct(site.id, { price: 8, tax: 14, totalPrice: 8 })
  const order = await createTestOrder(user.id, site.id, { tabId: tab.id, status: 'accepted', paymentAmount: 16, totalPrice: 16, paymentRef: null })
  await createTestOrderItem(order.id, product.id, { quantity: 2, price: 8, totalPrice: 16, tax: 14 })
  return { user, partner, site, restaurant, tab }
}

function stubMollieSlow(paymentId: string) {
  const calls = { creates: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      calls.creates++
      await sleep(120)
      return new Response(JSON.stringify({ id: paymentId, _links: { checkout: { href: `https://m/c/${paymentId}` } } }), { status: 201 })
    }),
  )
  return calls
}

const base = (kind: AttemptKind, entityId: string, extra: Record<string, unknown> = {}) => ({
  provider: 'stripe', kind, entityId, amount: 10.49, ...extra,
})

/** A claimed + opened attempt (`ref` attached), as `createOnlineCheckout` leaves it mid-flight. */
async function openAttempt(kind: AttemptKind, entityId: string, ref: string, entityIds?: string[]) {
  const claim = await claimAttempt(base(kind, entityId, entityIds ? { entityIds } : {}))
  expect(claim.status).toBe('claimed')
  return attachRef(claim.attempt.id, ref, { checkoutUrl: `https://x/${ref}` })
}

const later = (ms: number) => new Date(Date.now() + ms)

// ─── the claim itself ────────────────────────────────────────────────────────

describe('claimAttempt — the atomic claim', () => {
  it('five concurrent claims: exactly ONE wins, the other four see the SAME attempt as busy', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => claimAttempt(base('reservation', 'res-concurrent'))),
    )
    const claimed = results.filter((r) => r.status === 'claimed')
    const busy = results.filter((r) => r.status === 'busy')
    expect(claimed).toHaveLength(1)
    expect(busy).toHaveLength(4)
    for (const b of busy) expect(b.attempt.id).toBe(claimed[0]!.attempt.id)
    expect(await prisma.paymentAttempt.count({ where: { kind: 'reservation', entityId: 'res-concurrent' } })).toBe(1)
    expect(claimed[0]!.attempt).toMatchObject({ status: 'creating', ref: null, activeKey: 'reservation:res-concurrent', amount: 10.49 })
  })

  it('a crashed `creating` claim (older than STALE_CLAIM_MS) is closed `failed` and re-claimed (G5)', async () => {
    const first = await claimAttempt(base('tab', 'tab-crash'))
    expect(first.status).toBe('claimed')

    // Fresh: still held by its owner.
    expect((await claimAttempt(base('tab', 'tab-crash'))).status).toBe('busy')

    await prisma.paymentAttempt.update({
      where: { id: first.attempt.id },
      data: { createdAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) },
    })
    const second = await claimAttempt(base('tab', 'tab-crash'))
    expect(second.status).toBe('claimed')
    expect(second.attempt.id).not.toBe(first.attempt.id)
    const old = await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: first.attempt.id } })
    expect(old).toMatchObject({ status: 'failed', activeKey: null })
  })

  it('an unrelated payable never blocks a claim', async () => {
    expect((await claimAttempt(base('reservation', 'r1'))).status).toBe('claimed')
    expect((await claimAttempt(base('reservation', 'r2'))).status).toBe('claimed')
    expect((await claimAttempt(base('order', 'r1'))).status).toBe('claimed') // same id, other kind
  })

  it('a rental group overlapping an active group is busy even through a different anchor', async () => {
    expect((await claimAttempt(base('rental-booking', 'b1', { entityIds: ['b1', 'b2'] }))).status).toBe('claimed')
    expect((await claimAttempt(base('rental-booking', 'b2', { entityIds: ['b2'] }))).status).toBe('busy')
    expect((await claimAttempt(base('rental-booking', 'b3', { entityIds: ['b3'] }))).status).toBe('claimed')
  })

  it('attachRef opens the attempt; releaseAttempt closes it and frees the claim', async () => {
    const { attempt } = await claimAttempt(base('order', 'o1'))
    const opened = await attachRef(attempt.id, 'tr_o1', { checkoutUrl: 'https://m/o1' })
    expect(opened).toMatchObject({ status: 'open', ref: 'tr_o1', checkoutUrl: 'https://m/o1' })
    expect((await findAttemptByRef('tr_o1'))?.id).toBe(attempt.id)
    expect((await findActiveAttempt('order', 'o1'))?.id).toBe(attempt.id)

    await releaseAttempt(attempt.id)
    expect(await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({ status: 'failed', activeKey: null, ref: 'tr_o1' })
    expect(await findActiveAttempt('order', 'o1')).toBeNull()
  })
})

describe('closeAttemptByRef', () => {
  it('is idempotent and NEVER downgrades `paid` / `orphan_refunded`', async () => {
    await openAttempt('reservation', 'res-close', 'tr_close')
    expect(await closeAttemptByRef('tr_close', 'paid')).toBe(true)
    expect(await closeAttemptByRef('tr_close', 'paid')).toBe(false) // second call: no-op
    expect(await closeAttemptByRef('tr_close', 'failed')).toBe(false) // late failure cannot erase a paid attempt
    expect(await closeAttemptByRef('tr_close', 'superseded')).toBe(false)
    expect(await prisma.paymentAttempt.findUniqueOrThrow({ where: { ref: 'tr_close' } })).toMatchObject({ status: 'paid', activeKey: null })

    await openAttempt('reservation', 'res-orphan', 'tr_orphan')
    await prisma.paymentAttempt.update({ where: { ref: 'tr_orphan' }, data: { status: 'orphan_refunded', activeKey: null } })
    expect(await closeAttemptByRef('tr_orphan', 'failed')).toBe(false)
    expect((await prisma.paymentAttempt.findUniqueOrThrow({ where: { ref: 'tr_orphan' } })).status).toBe('orphan_refunded')
  })

  it('an unknown ref is a no-op (payables created before the ledger, demo refs)', async () => {
    expect(await closeAttemptByRef('tr_never_seen', 'failed')).toBe(false)
    expect(await findAttemptByRef('tr_never_seen')).toBeNull()
  })

  it('closing frees the claim: the next claim wins', async () => {
    await openAttempt('reservation', 'res-free', 'tr_free')
    await closeAttemptByRef('tr_free', 'failed')
    expect((await claimAttempt(base('reservation', 'res-free'))).status).toBe('claimed')
  })
})

describe('deadReason (pure decision)', () => {
  const t0 = new Date('2026-12-05T10:00:00Z')
  const at = (ms: number) => new Date(t0.getTime() + ms)
  const open = { status: 'open', ref: 'tr_a', createdAt: t0, updatedAt: t0 }
  it.each([
    ['creating, fresh', { status: 'creating', ref: null, createdAt: t0, updatedAt: t0 }, null, 1000, null],
    ['creating, stale', { status: 'creating', ref: null, createdAt: t0, updatedAt: t0 }, null, STALE_CLAIM_MS + 1, 'failed'],
    ['open, payable points at it and is in flight', open, { exists: true, ref: 'tr_a', inFlight: true }, 10 * 60_000, null],
    ['open, payable points at a DIFFERENT ref', open, { exists: true, ref: 'tr_b', inFlight: true }, 1, 'superseded'],
    ['open, payable deleted', open, { exists: false, ref: null, inFlight: false }, 1, 'superseded'],
    ['open, payable failed (ref kept)', open, { exists: true, ref: 'tr_a', inFlight: false }, 1, 'superseded'],
    ['open, null ref inside the record grace', open, { exists: true, ref: null, inFlight: false }, RECORD_GRACE_MS - 1, null],
    ['open, null ref past the record grace', open, { exists: true, ref: null, inFlight: false }, RECORD_GRACE_MS + 1, 'superseded'],
  ] as const)('%s', (_name, attempt, entity, ageMs, expected) => {
    expect(deadReason(attempt, entity, at(ageMs))).toBe(expected)
  })
})

describe('keys', () => {
  it('activeKey is `${kind}:${entityId}`; a rental group anchors on its lowest id regardless of order', () => {
    expect(activeKeyFor('tab', 'abc')).toBe('tab:abc')
    expect(rentalGroupAnchor(['b3', 'b1', 'b2'])).toBe('b1')
  })
})

// ─── a dead attempt never blocks a legitimate retry, per payable kind ────────

describe('retry: a dead attempt does not block a new claim (each kind\'s real retry path)', () => {
  it('reservation: payment_failed (ref kept on the row) → superseded immediately', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: 'tr_f1', paymentAmount: 10 })
    await openAttempt('reservation', res.id, 'tr_f1')
    // still processing → live → busy
    expect((await claimAttempt(base('reservation', res.id))).status).toBe('busy')
    await prisma.reservation.update({ where: { id: res.id }, data: { status: 'payment_failed' } })
    const retry = await claimAttempt(base('reservation', res.id))
    expect(retry.status).toBe('claimed')
    expect((await findAttemptByRef('tr_f1'))?.status).toBe('superseded')
  })

  it('reservation walk-in collect reverted to cash (paid-in-cash, null ref): blocked only inside the record grace', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'paid-in-cash', paymentRef: null, paymentAmount: 10 })
    await openAttempt('reservation', res.id, 'tr_w1')
    expect((await claimAttempt(base('reservation', res.id))).status).toBe('busy') // ms between attachRef and the payable write
    const retry = await claimAttempt({ ...base('reservation', res.id), now: later(RECORD_GRACE_MS + 1000) })
    expect(retry.status).toBe('claimed')
    expect((await findAttemptByRef('tr_w1'))?.status).toBe('superseded')
  })

  it('reservation: the payable moved on to a DIFFERENT ref → the old attempt is superseded at once', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: 'tr_new', paymentAmount: 10 })
    await openAttempt('reservation', res.id, 'tr_old')
    expect((await claimAttempt(base('reservation', res.id))).status).toBe('claimed')
    expect((await findAttemptByRef('tr_old'))?.status).toBe('superseded')
  })

  it('order: payment_failed → retry claims', async () => {
    const { user, site } = await vivaVenue('food-and-beverage')
    const order = await createTestOrder(user.id, site.id, { status: 'processing', paymentRef: 'tr_o9', paymentAmount: 10 })
    await openAttempt('order', order.id, 'tr_o9')
    expect((await claimAttempt(base('order', order.id))).status).toBe('busy')
    await prisma.order.update({ where: { id: order.id }, data: { status: 'payment_failed' } })
    expect((await claimAttempt(base('order', order.id))).status).toBe('claimed')
  })

  it('rental group: payment_failed on every booking → retry (even through a different anchor) claims', async () => {
    const { ids } = await rentalGroup(2)
    const sorted = [...ids].sort()
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'processing', paymentRef: 'tr_rg' } })
    await openAttempt('rental-booking', rentalGroupAnchor(sorted), 'tr_rg', sorted)
    expect((await claimAttempt(base('rental-booking', sorted[0]!, { entityIds: sorted }))).status).toBe('busy')
    expect((await isCurrentRef('rental-booking', sorted[0]!, 'tr_rg', undefined, sorted))).toBe(true)
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'payment_failed' } })
    expect((await claimAttempt(base('rental-booking', sorted[0]!, { entityIds: sorted }))).status).toBe('claimed')
  })

  it('tab: the Mollie route reverted the claim (open, null ref) → retry claims after the grace', async () => {
    const { tab } = await tabFixture()
    await prisma.tableTab.update({ where: { id: tab.id }, data: { status: 'pending_payment', paymentRef: 'tr_t1' } })
    await openAttempt('tab', tab.id, 'tr_t1')
    await prisma.tableTab.update({ where: { id: tab.id }, data: { status: 'open', paymentRef: null } }) // revertClaim
    expect((await claimAttempt(base('tab', tab.id))).status).toBe('busy') // inside the grace
    expect((await claimAttempt({ ...base('tab', tab.id), now: later(RECORD_GRACE_MS + 1000) })).status).toBe('claimed')
  })

  it('tab: releaseTabClaim (the packages/data revert) closes the attempt, so a retry claims at once', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    await prisma.tableTab.update({ where: { id: tab.id }, data: { paymentRef: 'tr_t2' } })
    await openAttempt('tab', tab.id, 'tr_t2')
    await releaseTabClaim(tab.id)
    expect((await findAttemptByRef('tr_t2'))?.status).toBe('failed')
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    expect((await claimAttempt(base('tab', tab.id))).status).toBe('claimed')
  })

  it('table deposit: reverted (null ref) after the grace, or hard-deleted by cleanup → retry claims', async () => {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const restaurant = await createTestRestaurant(partner.userId)
    const tr = await createTestTableReservation(restaurant.id, {
      status: 'pending_payment', depositStatus: 'pending', depositAmount: 20, paymentRef: 'tr_d1',
    })
    await openAttempt('table-deposit', tr.id, 'tr_d1')
    expect((await claimAttempt(base('table-deposit', tr.id))).status).toBe('busy') // live
    await prisma.tableReservation.delete({ where: { id: tr.id } }) // reservations-cleanup / cleanupStalePendingDeposits
    expect((await claimAttempt(base('table-deposit', tr.id))).status).toBe('claimed')
    expect((await findAttemptByRef('tr_d1'))?.status).toBe('superseded')
    // the attempt row SURVIVES the payable (no FK): a late payment can still be matched
    expect(await findAttemptByRef('tr_d1')).not.toBeNull()
  })

  it('a payable with NO attempt (created before the ledger) is simply claimable', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: 'tr_legacy', paymentAmount: 10 })
    expect(await findActiveAttempt('reservation', res.id)).toBeNull()
    expect(await isCurrentRef('reservation', res.id, 'tr_legacy')).toBe(true)
    expect((await claimAttempt(base('reservation', res.id))).status).toBe('claimed')
  })
})

// ─── G2: concurrent creates → ONE provider payment ───────────────────────────

describe('G2 — concurrent creates mint ONE provider payment and answer the same checkout', () => {
  it('createOnlineCheckout (Viva stub), reservation: one provider order, both callers get the same url + ref', async () => {
    const { res, input } = await vivaReservation()
    const [a, b] = await Promise.all([createOnlineCheckout(input), createOnlineCheckout(input)])
    expect(viva.orders).toBe(1)
    expect(a).toMatchObject({ status: 'ok' })
    expect(b).toEqual(a)

    const attempts = await prisma.paymentAttempt.findMany({ where: { kind: 'reservation', entityId: res.id } })
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ status: 'open', provider: 'viva', amount: 10.49, guestServiceFee: 0.49, collect: false })
    if (a.status === 'ok') expect(attempts[0]!.ref).toBe(a.paymentRef)
    const stored = await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })
    expect(stored).toMatchObject({ status: 'processing', paymentRef: attempts[0]!.ref, guestServiceFee: 0.49 })

    // a later repeat (double click after the first finished) is answered with the same checkout, no new order
    const c = await createOnlineCheckout(input)
    expect(c).toEqual(a)
    expect(viva.orders).toBe(1)
  })

  it('createOnlineCheckout, order and table deposit: one provider order each', async () => {
    const { user, site } = await vivaVenue('food-and-beverage', 14)
    const product = await createTestProduct(site.id, { price: 15, tax: 14, totalPrice: 15 })
    const order = await createTestOrder(user.id, site.id, { paymentAmount: 15, paymentRef: null, status: 'pending' })
    await createTestOrderItem(order.id, product.id, { price: 15, totalPrice: 15 })
    const input: CheckoutInput = { kind: 'order', orderId: order.id, provider: 'viva', ...OPTS }
    const [a, b] = await Promise.all([createOnlineCheckout(input), createOnlineCheckout(input)])
    expect(viva.orders).toBe(1)
    expect(a).toMatchObject({ status: 'ok' })
    expect(b).toEqual(a)
  })

  it('createOnlineCheckout, rental group (ids in different order): one provider order', async () => {
    const { ids } = await rentalGroup(2)
    const [a, b] = await Promise.all([
      createOnlineCheckout({ kind: 'rental', rentalBookingIds: ids, provider: 'viva', ...OPTS }),
      createOnlineCheckout({ kind: 'rental', rentalBookingIds: [...ids].reverse(), provider: 'viva', ...OPTS }),
    ])
    expect(viva.orders).toBe(1)
    expect(a).toMatchObject({ status: 'ok' })
    expect(b).toEqual(a)
    const attempts = await prisma.paymentAttempt.findMany({ where: { kind: 'rental-booking' } })
    expect(attempts).toHaveLength(1)
    expect(attempts[0]!.entityIds).toEqual([...ids].sort())
  })

  it('createReservationMolliePayment: one Mollie POST, both callers get the same checkout url + payment id', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'pending', paymentAmount: 10, paymentRef: null })
    const calls = stubMollieSlow('tr_one')
    const [a, b] = await Promise.all([
      createReservationMolliePayment(res.id, OPTS),
      createReservationMolliePayment(res.id, OPTS),
    ])
    expect(calls.creates).toBe(1)
    expect(a).toEqual({ status: 'ok', checkoutUrl: 'https://m/c/tr_one', paymentId: 'tr_one' })
    expect(b).toEqual(a)
    expect(await prisma.paymentAttempt.findMany({ where: { entityId: res.id } })).toMatchObject([
      { status: 'open', ref: 'tr_one', provider: 'mollie', amount: 10.49 },
    ])
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).paymentRef).toBe('tr_one')
  })

  it('createReservationMolliePayment with collect:true records a collect attempt', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'paid-in-cash', paymentAmount: 10, paymentRef: null })
    stubMollieSlow('tr_collect')
    await createReservationMolliePayment(res.id, { ...OPTS, metadataExtra: { collect: true } })
    expect((await findAttemptByRef('tr_collect'))?.collect).toBe(true)
  })

  it('createRentalBookingMolliePayment: one Mollie POST for a group asked twice (ids in different order)', async () => {
    const { ids } = await rentalGroup(3)
    const calls = stubMollieSlow('tr_rent_one')
    const [a, b] = await Promise.all([
      createRentalBookingMolliePayment(ids, OPTS),
      createRentalBookingMolliePayment([...ids].reverse(), OPTS),
    ])
    expect(calls.creates).toBe(1)
    expect(a).toMatchObject({ status: 'ok', paymentId: 'tr_rent_one' })
    expect(b).toEqual(a)
    expect(await prisma.rentalBooking.count({ where: { paymentRef: 'tr_rent_one' } })).toBe(3)
  })

  it('a provider failure releases the claim: the retry mints a fresh payment', async () => {
    const { res, input } = await vivaReservation()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { vivaAdapter } = await import('./payment-providers/viva-adapter')
    const spy = vi.spyOn(vivaAdapter, 'createCheckout').mockRejectedValueOnce(new Error('viva down'))
    expect(await createOnlineCheckout(input)).toMatchObject({ status: 'error', reason: 'provider_error' })
    spy.mockRestore()
    const failed = await prisma.paymentAttempt.findFirstOrThrow({ where: { entityId: res.id } })
    expect(failed).toMatchObject({ status: 'failed', activeKey: null, ref: null })

    // reservation is payment_failed (today's behaviour) — make it payable again as the retry path does
    await prisma.reservation.update({ where: { id: res.id }, data: { status: 'pending' } })
    expect(await createOnlineCheckout(input)).toMatchObject({ status: 'ok' })
    expect(await prisma.paymentAttempt.count({ where: { entityId: res.id } })).toBe(2)
  })
})

// ─── G5: the ref write fails after the provider create ───────────────────────

describe('G5 — the provider payment stays findable and the party can pay again', () => {
  it('ref write on the payable throws after the provider create: the attempt keeps the ref, the tab is released', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const real = prisma.tableTab.update.bind(prisma.tableTab)
    vi.spyOn(prisma.tableTab, 'update').mockImplementation(((args: Parameters<typeof real>[0]) => {
      if (typeof (args.data as { paymentRef?: unknown }).paymentRef === 'string') throw new Error('injected')
      return real(args)
    }) as unknown as typeof prisma.tableTab.update)

    await expect(createOnlineCheckout({ kind: 'tab', tabId: tab.id, provider: 'viva', ...OPTS })).rejects.toThrow('injected')
    vi.restoreAllMocks()

    const attempt = await prisma.paymentAttempt.findFirstOrThrow({ where: { entityId: tab.id } })
    expect(attempt.ref).toMatch(/^vso_\d{16}$/) // the minted provider payment is findable
    expect(attempt).toMatchObject({ status: 'superseded', activeKey: null, kind: 'tab' })
    expect(await findAttemptByRef(attempt.ref!)).not.toBeNull()
    const after = await prisma.tableTab.findUniqueOrThrow({ where: { id: tab.id } })
    expect(after).toMatchObject({ status: 'open', paymentRef: null })
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
  })

  it('process died after the provider create (no catch ran): a stale claim no longer wedges the tab', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    // the dead process left: tab pending_payment / null ref, attempt `open` WITH the minted ref
    const { attempt } = await claimAttempt(base('tab', tab.id, { provider: 'viva' }))
    await attachRef(attempt.id, 'vso_9999999999999999', { checkoutUrl: 'https://viva/x' })

    // right after the crash a second payer is told "in progress" (it may be the live request)…
    expect(await claimTabForPayment(tab.id)).toBe('in_progress')
    // …once the attempt is past the record grace nobody is going to record it: the claim is released.
    await prisma.paymentAttempt.update({
      where: { id: attempt.id },
      data: { updatedAt: new Date(Date.now() - RECORD_GRACE_MS - 1000) },
    })
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    expect((await findAttemptByRef('vso_9999999999999999'))?.status).toBe('failed')
  })

  it('a claim that crashed before the provider answered (`creating`) is released after STALE_CLAIM_MS', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const { attempt } = await claimAttempt(base('tab', tab.id, { provider: 'viva' }))
    expect(await claimTabForPayment(tab.id)).toBe('in_progress')
    await prisma.paymentAttempt.update({ where: { id: attempt.id }, data: { createdAt: new Date(Date.now() - STALE_CLAIM_MS - 1000) } })
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
  })

  it('a pending_payment tab with NO attempt (pre-ledger) is only released once the tab itself is stale', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    expect(await claimTabForPayment(tab.id)).toBe('in_progress')
    await prisma.$executeRawUnsafe(`UPDATE table_tab SET updated_at = now() - interval '10 minutes' WHERE id = '${tab.id}'`)
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
  })
})

// ─── closing: confirmed → paid ───────────────────────────────────────────────

describe('a confirmed payable marks its attempt `paid`', () => {
  it('reservation (Viva online, full flow); a second confirm is a no-op', async () => {
    const { res, input } = await vivaReservation()
    const out = await createOnlineCheckout(input)
    if (out.status !== 'ok') throw new Error('checkout failed')
    expect((await findAttemptByRef(out.paymentRef))?.status).toBe('open')
    await processConfirmedReservation(res.id)
    expect(await findAttemptByRef(out.paymentRef)).toMatchObject({ status: 'paid', activeKey: null })
    await processConfirmedReservation(res.id)
    expect((await findAttemptByRef(out.paymentRef))?.status).toBe('paid')
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PARTNER' } })).toBe(1)
  })

  it('a replay heals an attempt a crash left `open` (the idempotency guard returns early)', async () => {
    const { res, input } = await vivaReservation()
    const out = await createOnlineCheckout(input)
    if (out.status !== 'ok') throw new Error('checkout failed')
    await processConfirmedReservation(res.id)
    await prisma.paymentAttempt.update({ where: { ref: out.paymentRef }, data: { status: 'open' } })
    await processConfirmedReservation(res.id)
    expect((await findAttemptByRef(out.paymentRef))?.status).toBe('paid')
  })

  it('rental group', async () => {
    const { ids } = await rentalGroup(2)
    stubMollieSlow('tr_rpaid')
    await createRentalBookingMolliePayment(ids, OPTS)
    await processConfirmedRentalBooking('tr_rpaid')
    expect(await findAttemptByRef('tr_rpaid')).toMatchObject({ status: 'paid', activeKey: null })
  })

  it('order', async () => {
    const { user, site } = await vivaVenue('food-and-beverage', 14)
    const product = await createTestProduct(site.id, { price: 15, tax: 14, totalPrice: 15 })
    const order = await createTestOrder(user.id, site.id, { paymentAmount: 15, paymentRef: null, status: 'pending' })
    await createTestOrderItem(order.id, product.id, { price: 15, totalPrice: 15 })
    const out = await createOnlineCheckout({ kind: 'order', orderId: order.id, provider: 'viva', ...OPTS })
    if (out.status !== 'ok') throw new Error('checkout failed')
    await processConfirmedOrder(order.id)
    expect(await findAttemptByRef(out.paymentRef)).toMatchObject({ status: 'paid', activeKey: null })
  })

  it('tab', async () => {
    const { tab } = await tabFixture()
    expect(await claimTabForPayment(tab.id)).toBe('claimed')
    const out = await createOnlineCheckout({ kind: 'tab', tabId: tab.id, provider: 'viva', ...OPTS })
    if (out.status !== 'ok') throw new Error('checkout failed')
    await processConfirmedTabPayment(tab.id)
    expect(await findAttemptByRef(out.paymentRef)).toMatchObject({ status: 'paid', activeKey: null })
  })

  it('demo refs and rows without an attempt confirm exactly as before (no attempt, no error)', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const res = await createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: `pi_demo_${Date.now()}`, paymentAmount: 10, guestServiceFee: 0.49 })
    await processConfirmedReservation(res.id)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).status).toBe('complete')
    expect(await prisma.paymentAttempt.count()).toBe(0)
  })
})

// ─── G3: a stale ref cannot wipe the live payment ────────────────────────────

describe('G3 — pay.fail with a stale ref', () => {
  async function processingReservation(ref: string, over: Record<string, unknown> = {}) {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    return createTestReservation(user.id, site.id, [item.id], { status: 'processing', paymentRef: ref, paymentAmount: 10, guestServiceFee: 0.49, ...over })
  }

  it('is rejected, leaves the live ref and status untouched, and closes the OLD attempt', async () => {
    const res = await processingReservation('tr_live')
    await openAttempt('reservation', res.id, 'tr_stale') // the attempt the payable has since moved on from
    expect((await claimAttempt(base('reservation', res.id))).status).toBe('claimed') // supersedes it
    const live = await findActiveAttempt('reservation', res.id)
    await attachRef(live!.id, 'tr_live', { checkoutUrl: 'https://x/tr_live' })
    expect((await findAttemptByRef('tr_stale'))?.status).toBe('superseded')

    const out = await applyTransition(res.id, 'pay.fail', { ref: 'tr_stale' })
    expect(out).toMatchObject({ outcome: 'rejected', reason: 'stale ref' })
    const after = await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })
    expect(after).toMatchObject({ status: 'processing', paymentRef: 'tr_live', guestServiceFee: 0.49 })
    expect((await findAttemptByRef('tr_stale'))?.status).toBe('superseded') // already closed: untouched
    expect((await findAttemptByRef('tr_live'))?.status).toBe('open')
  })

  it('a stale ref never downgrades a `paid` attempt', async () => {
    const res = await processingReservation('tr_live2')
    await openAttempt('reservation', 'x', 'tr_paidold')
    await closeAttemptByRef('tr_paidold', 'paid')
    expect(await applyTransition(res.id, 'pay.fail', { ref: 'tr_paidold' })).toMatchObject({ outcome: 'rejected', reason: 'stale ref' })
    expect((await findAttemptByRef('tr_paidold'))?.status).toBe('paid')
  })

  it('the CURRENT ref fails the payment and closes its attempt', async () => {
    const res = await processingReservation('tr_cur')
    await openAttempt('reservation', res.id, 'tr_cur')
    const out = await applyTransition(res.id, 'pay.fail', { ref: 'tr_cur' })
    expect(out.outcome).toBe('applied')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).status).toBe('payment_failed')
    expect(await findAttemptByRef('tr_cur')).toMatchObject({ status: 'failed', activeKey: null })
  })

  it('without `ref` the event behaves exactly as before', async () => {
    const res = await processingReservation('tr_noref')
    expect((await applyTransition(res.id, 'pay.fail')).outcome).toBe('applied')
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).status).toBe('payment_failed')
  })

  it('walk-in collect: a late failure of collect A cannot wipe collect B (F4)', async () => {
    const { user, site } = await vivaVenue('sunbed-rental')
    const item = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const walk = await createTestReservation(user.id, site.id, [item.id], {
      status: 'processing', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: 'tr_B', paymentAmount: 10, guestServiceFee: 0.49,
    })
    await openAttempt('reservation', walk.id, 'tr_B')
    const out = await applyTransition(walk.id, 'pay.fail', { ref: 'tr_A' })
    expect(out).toMatchObject({ outcome: 'rejected', reason: 'stale ref' })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: walk.id } })).toMatchObject({ status: 'processing', paymentRef: 'tr_B' })
    // the live ref failing for real reverts the walk-in and clears the ref
    expect((await applyTransition(walk.id, 'pay.fail', { ref: 'tr_B' })).outcome).toBe('applied')
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: walk.id } })).toMatchObject({ paymentRef: null })
    expect((await findAttemptByRef('tr_B'))?.status).toBe('failed')
  })
})

// ─── M3: write-ahead for the Viva terminal ───────────────────────────────────

describe('M3 — Viva terminal write-ahead', () => {
  async function cashWalkIn() {
    const user = await createTestUser()
    await createTestPartnerAccount(user.id, { vivaMerchantId: 'merchant_1' })
    const site = await createTestSite(user.id, { type: 'paid', price: 10 })
    const terminal = await createTestVivaTerminal(site.id)
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, { siteId: site.id, serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0.49, percentage: null })
    const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
    const { start, end } = siteDayBounds(HELSINKI)
    const res = await createTestReservation(user.id, site.id, [item.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null, paymentAmount: 10, from: start, to: end,
    })
    return { res, terminal, site }
  }

  it('the ref, `processing`, the fee snapshot and the attempt are persisted BEFORE createSale', async () => {
    const { res, terminal } = await cashWalkIn()
    const out = await applyTransition(res.id, 'collect.start', { collect: { method: 'card', terminalId: terminal.terminalId } })
    expect(out.outcome).toBe('applied')
    expect(viva.sales).toHaveLength(1)
    const ref = `viva_${viva.sales[0]!.sessionId}`
    // what the DB said at the instant the terminal was told to take the card:
    expect(viva.atSale).toEqual({ ref, status: 'processing', attemptRef: ref, attemptStatus: 'open' })
    expect(await findAttemptByRef(ref)).toMatchObject({
      provider: 'viva-terminal', kind: 'reservation', entityId: res.id, collect: true, amount: 10.49, guestServiceFee: 0.49, status: 'open',
    })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).toMatchObject({ paymentRef: ref, status: 'processing', guestServiceFee: 0.49 })
  })

  it('createSale throws: the walk-in reverts to unsettled cash AND the attempt is released', async () => {
    const { res, terminal } = await cashWalkIn()
    viva.failSale = true
    const out = await applyTransition(res.id, 'collect.start', { collect: { method: 'card', terminalId: terminal.terminalId } })
    expect(out).toMatchObject({ outcome: 'effect-failed', effect: 'vivaSale' })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).toMatchObject({ status: 'paid-in-cash', paymentRef: null, guestServiceFee: null })
    const attempt = await prisma.paymentAttempt.findFirstOrThrow({ where: { entityId: res.id } })
    expect(attempt).toMatchObject({ status: 'failed', activeKey: null })
    // and the staff can simply try again
    viva.failSale = false
    expect((await applyTransition(res.id, 'collect.start', { collect: { method: 'card', terminalId: terminal.terminalId } })).outcome).toBe('applied')
  })

  it('collect → abandon → collect again: the abandoned attempt is closed `abandoned` and never blocks the second collect (F4)', async () => {
    const { res, terminal } = await cashWalkIn()
    const start = { collect: { method: 'card' as const, terminalId: terminal.terminalId, abortPollMs: 0 } }
    expect((await applyTransition(res.id, 'collect.start', start)).outcome).toBe('applied')
    const first = viva.sales[0]!.sessionId
    expect((await applyTransition(res.id, 'collect.abandon', start)).outcome).toBe('applied')
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).toMatchObject({ status: 'paid-in-cash', paymentRef: null })
    expect((await findAttemptByRef(`viva_${first}`))).toMatchObject({ status: 'abandoned', activeKey: null })

    expect((await applyTransition(res.id, 'collect.start', start)).outcome).toBe('applied')
    expect(viva.sales).toHaveLength(2)
    const second = `viva_${viva.sales[1]!.sessionId}`
    // a late failure event for collect A cannot wipe collect B
    expect(await applyTransition(res.id, 'pay.fail', { ref: `viva_${first}` })).toMatchObject({ outcome: 'rejected', reason: 'stale ref' })
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).paymentRef).toBe(second)
  })
})
