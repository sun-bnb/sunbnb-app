/**
 * Founder 2026-12-17: a staff card payment that does not succeed leaves the sunbed exactly as it was
 * before the attempt. Real sunbnb_test DB, real machine / attempt ledger / invoicing; only the Stripe
 * SDK (a stateful Checkout Session store), the Tap to Pay terminal helpers and the refund dispatcher
 * are faked.
 *
 * Each test fails when the bug it names exists: a marked row left behind unpaid, a hold not restored,
 * seats not merged back, a paid payment rolled back, a legacy row changed, a late payment revived.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

const m = vi.hoisted(() => {
  type Sess = { id: string; status: 'open' | 'complete' | 'expired'; paid: boolean; params: any; account: string }
  return {
    sessions: new Map<string, Sess>(),
    seq: 0,
    createError: null as Error | null,
    expireCalls: [] as string[],
    refund: vi.fn(),
    tapCancel: vi.fn(),
    emails: [] as string[],
  }
})

vi.mock('./email', () => ({ sendEmail: vi.fn(async (e: { subject: string }) => { m.emails.push(e.subject); return { id: 'x' } }) }))
vi.mock('./reservation-emails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reservation-emails')>()),
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./refund', () => ({ issueReservationRefund: m.refund }))
vi.mock('./stripe/terminal', () => ({
  ensureTerminalLocation: vi.fn().mockResolvedValue('tml_1'),
  createTerminalPaymentIntent: vi.fn().mockResolvedValue({ paymentIntentId: 'pi_tap_1', clientSecret: 'secret' }),
  cancelTerminalPaymentIntent: m.tapCancel,
  createConnectionToken: vi.fn(),
}))
vi.mock('./stripe/client', () => ({
  getStripeClient: () => { throw new Error('unused') },
  getStripeConnectClient: () => ({
    paymentIntents: {
      retrieve: async () => ({ id: 'pi_tap_1', status: 'requires_payment_method', latest_charge: null, metadata: {} }),
    },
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
            id, status: s.status, payment_status: s.paid ? 'paid' : 'unpaid',
            amount_total: s.params.line_items.reduce((t: number, l: any) => t + l.price_data.unit_amount * l.quantity, 0),
            payment_intent: { id: `pi_${id}`, status: paid ? 'succeeded' : 'requires_payment_method', latest_charge: paid ? { id: `ch_${id}`, refunded: false } : null },
            metadata: s.params.metadata,
          }
        },
        expire: async (id: string) => {
          m.expireCalls.push(id)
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
  createTestInventoryItem, createTestReservation, createTestOrder, createTestSubscription, resetCounter,
} from './test/fixtures'
import { applyTransition } from './reservation-machine-apply'
import { reverifyAndFinalizeReservation } from './reservation-payment'
import { confirmPaidByRef, failPaymentByRef } from './payment-confirm'
import { findAttemptByRef } from './payment-attempt'
import { reserveWithConflictGuard } from './reservations'
import { siteDayBounds } from './site-day'
import { rollbackCollectWalkIn, sweepCollectRollbacks } from './collect-sweep'
import {
  FRESH_CARD_WALKIN_ROLLBACK, mergeIntoHoldMarker, restoreHoldMarker, parseCollectRollback,
} from './collect-rollback'

const HELSINKI = { latitude: 60.1699, longitude: 24.9384 }
const ACCT = 'acct_rb'

let user: Awaited<ReturnType<typeof createTestUser>>
let site: Awaited<ReturnType<typeof createTestSite>>

async function setup() {
  user = await createTestUser()
  const pa = await createTestPartnerAccount(user.id, { stripeConnectAccountId: ACCT, stripeConnectChargesEnabled: true })
  await createTestSubscription(pa.userId, 'PRO')
  site = await createTestSite(user.id, { type: 'paid', price: 10, paymentProvider: 'stripe' })
  const settings = await createTestSettings()
  await createTestServiceFee(settings.id, { serviceCode: 'sunbed-rental', chargeType: 'fixed', feeAmount: 0.49, percentage: null })
}

beforeEach(async () => {
  await cleanDatabase()
  resetCounter()
  m.sessions.clear(); m.seq = 0; m.createError = null; m.expireCalls.length = 0; m.emails.length = 0
  m.refund.mockReset().mockResolvedValue({ status: 'ok', provider: 'stripe' })
  m.tapCancel.mockReset().mockResolvedValue('canceled')
  await setup()
})
afterAll(disconnectDatabase)

const day = () => siteDayBounds(HELSINKI)
const reload = (id: string) => prisma.reservation.findUnique({ where: { id } })
const collectOpts = {
  collect: { buildRedirectUrl: (a: string) => `https://app.test/done?anonId=${a}`, webhookUrl: 'https://app.test/hook' },
}
const markPaid = (ref: string) => { const s = m.sessions.get(ref.replace('stripe_cs_', ''))!; s.status = 'complete'; s.paid = true }
const markExpired = (ref: string) => { m.sessions.get(ref.replace('stripe_cs_', ''))!.status = 'expired' }
const ageRow = (id: string, minutes: number) =>
  prisma.$executeRaw`UPDATE "Reservation" SET "updatedAt" = now() - make_interval(mins => ${minutes}) WHERE id = ${id}`

/** A fresh Card walk-in the way the partner action creates it: unsettled + marker, nothing paid. */
async function cardWalkIn(opts: { seats?: number; until?: Date; marker?: unknown; start?: boolean } = {}) {
  const { start, end } = day()
  const items = []
  for (let i = 0; i < (opts.seats ?? 1); i++) items.push(await createTestInventoryItem(user.id, site.id, { number: i + 1, price: 10 }))
  const r = await createTestReservation(user.id, site.id, items.map((i) => i.id), {
    status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
    paymentAmount: 10 * items.length, from: start, to: opts.until ?? end,
    collectRollback: opts.marker === undefined ? FRESH_CARD_WALKIN_ROLLBACK : opts.marker,
  })
  await prisma.reservationDay.create({ data: { reservationId: r.id, date: start, operationalStatus: 'walked-in', checkedInAt: new Date() } })
  if (opts.start !== false) {
    const res = await applyTransition(r.id, 'collect.start', collectOpts)
    expect(res.outcome).toBe('applied')
  }
  return { r, items }
}

const bookable = async (itemIds: string[]) => {
  const { start, end } = day()
  return reserveWithConflictGuard({
    itemIds, siteId: site.id, userId: user.id, type: 'days', from: start, to: end,
    status: 'paid-in-cash', operationalStatus: 'walked-in', paymentAmount: 10,
  })
}
const noMoney = async (id: string) => {
  expect(await prisma.invoice.count({ where: { reservationId: id } })).toBe(0)
  expect(await prisma.tillEntry.count({ where: { reservationId: id } })).toBe(0)
}

describe('fresh card walk-in (marker delete): every non-success end deletes it', () => {
  it('marker survives the create + collect.start, and a paid confirm clears it (-> collected)', async () => {
    const { r } = await cardWalkIn()
    const mid = await reload(r.id)
    expect(parseCollectRollback(mid!.collectRollback)).toEqual(FRESH_CARD_WALKIN_ROLLBACK)
    expect(mid!.status).toBe('processing')
    markPaid(mid!.paymentRef!)
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('complete')
    const after = await reload(r.id)
    expect(after).toMatchObject({ status: 'complete', collectRollback: null })
    expect(await prisma.invoice.count({ where: { reservationId: r.id } })).toBe(3)
  })

  it('pay.fail (provider failed/expired): the row is GONE, the seat is bookable again, no invoice / till / day rows, attempt failed', async () => {
    const { r, items } = await cardWalkIn()
    const ref = (await reload(r.id))!.paymentRef!
    markExpired(ref)
    expect((await reverifyAndFinalizeReservation(r.id)).settled).toBe('failed')
    const res = await applyTransition(r.id, 'pay.fail', { ref })
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'rolled-back', rollback: 'deleted' } })
    expect(await reload(r.id)).toBeNull()
    expect(await prisma.reservationDay.count({ where: { reservationId: r.id } })).toBe(0)
    expect((await findAttemptByRef(ref))!.status).toBe('failed')
    await noMoney(r.id)
    expect((await bookable(items.map((i) => i.id))).outcome).toBe('created')
  })

  it('pay.fail through the webhook entry (failPaymentByRef) also rolls back', async () => {
    const { r } = await cardWalkIn()
    const ref = (await reload(r.id))!.paymentRef!
    markExpired(ref)
    expect((await failPaymentByRef(ref)).outcome).toBe('failed')
    expect(await reload(r.id)).toBeNull()
  })

  it('collect.abandon (QR): the Checkout Session is expired, the row deleted, attempt abandoned, seat bookable', async () => {
    const { r, items } = await cardWalkIn()
    const ref = (await reload(r.id))!.paymentRef!
    const res = await applyTransition(r.id, 'collect.abandon')
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'rolled-back', rollback: 'deleted' } })
    expect(m.expireCalls).toEqual(['cs_test_1'])
    expect(await reload(r.id)).toBeNull()
    expect((await findAttemptByRef(ref))!.status).toBe('abandoned')
    expect((await bookable(items.map((i) => i.id))).outcome).toBe('created')
  })

  it('collect.abandon (Tap to Pay): intent cancelled, row deleted', async () => {
    const { start, end } = day()
    const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
    const r = await createTestReservation(user.id, site.id, [item.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
      paymentAmount: 10, from: start, to: end, collectRollback: FRESH_CARD_WALKIN_ROLLBACK,
    })
    expect((await applyTransition(r.id, 'collect.start', { collect: { method: 'tap-to-pay' } })).outcome).toBe('applied')
    expect((await reload(r.id))!.paymentRef).toBe('stripe_pi_pi_tap_1')
    const res = await applyTransition(r.id, 'collect.abandon')
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'rolled-back' } })
    expect(m.tapCancel).toHaveBeenCalled()
    expect(await reload(r.id)).toBeNull()
  })

  it('a provider failure inside collect.start rolls back at once (effect-failed, rolledBack, row gone)', async () => {
    m.createError = new Error('stripe down')
    const { r, items } = await cardWalkIn({ start: false })
    const res = await applyTransition(r.id, 'collect.start', collectOpts)
    expect(res).toMatchObject({ outcome: 'effect-failed', rolledBack: 'deleted' })
    expect(await reload(r.id)).toBeNull()
    await noMoney(r.id)
    expect((await bookable(items.map((i) => i.id))).outcome).toBe('created')
  })

  it('a venue that cannot take the payment at all (Stripe not connected) rolls back too', async () => {
    await prisma.partnerAccount.update({ where: { userId: user.id }, data: { stripeConnectChargesEnabled: false } })
    const { r } = await cardWalkIn({ start: false })
    expect(await applyTransition(r.id, 'collect.start', collectOpts)).toMatchObject({ outcome: 'effect-failed', rolledBack: 'deleted' })
    expect(await reload(r.id)).toBeNull()
  })

  it('multi-seat + multi-day: every seat is freed and the future day rows go with the row', async () => {
    const { start } = day()
    const until = new Date(start.getTime() + 3 * 86_400_000)
    const { r, items } = await cardWalkIn({ seats: 2, until })
    for (const d of [2, 3]) {
      await prisma.reservationDay.create({ data: { reservationId: r.id, date: new Date(start.getTime() + d * 86_400_000), operationalStatus: 'expected' } })
    }
    expect(await applyTransition(r.id, 'collect.abandon')).toMatchObject({ data: { paymentStatus: 'rolled-back' } })
    expect(await reload(r.id)).toBeNull()
    expect(await prisma.reservationDay.count({ where: { reservationId: r.id } })).toBe(0)
    expect((await bookable(items.map((i) => i.id))).outcome).toBe('created')
  })

  it('PAID during abandon: confirmed (invoices, marker cleared), never rolled back', async () => {
    const { r } = await cardWalkIn()
    markPaid((await reload(r.id))!.paymentRef!)
    const res = await applyTransition(r.id, 'collect.abandon')
    expect(res).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'complete' } })
    expect(await reload(r.id)).toMatchObject({ status: 'complete', collectRollback: null })
    expect(m.expireCalls).toHaveLength(0)
    expect(await prisma.invoice.count({ where: { reservationId: r.id } })).toBe(3)
  })

  it('a late PAID for a rolled-back row is refunded in full (orphan), never revived', async () => {
    const { r } = await cardWalkIn()
    const ref = (await reload(r.id))!.paymentRef!
    await applyTransition(r.id, 'collect.abandon')
    expect(await reload(r.id)).toBeNull()
    markPaid(ref) // the guest paid a moment after the operator closed the QR
    const out = await confirmPaidByRef(ref, { providerAmount: 10.49 })
    expect(out.outcome).toBe('orphan_refunded')
    expect(m.refund).toHaveBeenCalledTimes(1)
    expect(await reload(r.id)).toBeNull()
    expect(await prisma.invoice.count({ where: { reservationId: r.id } })).toBe(0)
  })

  it('rollbackCollectWalkIn: unsettled (collect never started) rolls back; a replay is `gone`', async () => {
    const { r, items } = await cardWalkIn({ start: false })
    expect(await rollbackCollectWalkIn(r.id)).toEqual({ status: 'rolled-back', rollback: 'deleted' })
    expect(await rollbackCollectWalkIn(r.id)).toEqual({ status: 'gone' })
    expect((await bookable(items.map((i) => i.id))).outcome).toBe('created')
  })

  it('rollbackCollectWalkIn on a collecting row closes the checkout; and PAID wins over a concurrent rollback', async () => {
    const a = await cardWalkIn()
    expect(await rollbackCollectWalkIn(a.r.id)).toEqual({ status: 'rolled-back', rollback: 'deleted' })
    expect(m.expireCalls).toHaveLength(1)

    const b = await cardWalkIn()
    const ref = (await reload(b.r.id))!.paymentRef!
    markPaid(ref)
    const [rb, cf] = await Promise.all([rollbackCollectWalkIn(b.r.id), confirmPaidByRef(ref, { providerAmount: 10.49 })])
    expect(['confirmed']).toContain(rb.status)
    expect(['confirmed', 'already']).toContain(cf.outcome)
    expect(await reload(b.r.id)).toMatchObject({ status: 'complete', collectRollback: null })
    expect(await prisma.invoice.count({ where: { reservationId: b.r.id } })).toBe(3) // exactly one confirmation
  })

  it('a marked row with money history (an F&B order on it) is NOT deleted: it falls back to the unsettled walk-in', async () => {
    const { r } = await cardWalkIn()
    await createTestOrder(user.id, site.id, { reservationId: r.id, status: 'pending', paymentRef: null })
    expect(await rollbackCollectWalkIn(r.id)).toEqual({ status: 'unsettled' })
    expect(await reload(r.id)).toMatchObject({ status: 'paid-in-cash', paymentRef: null })
  })
})

describe('hold conversions', () => {
  async function holdWithSeats(n: number) {
    const { start, end } = day()
    const items = []
    for (let i = 0; i < n; i++) items.push(await createTestInventoryItem(user.id, site.id, { number: i + 1, price: 10 }))
    const hold = await createTestReservation(user.id, site.id, items.map((i) => i.id), {
      status: 'held', operationalStatus: 'expected', paymentRef: null, paymentAmount: 0,
      from: start, to: end, guestName: 'Held for Ana', employeeId: null,
    })
    return { hold, items, start, end }
  }

  it('whole hold converted by card + fail: the hold is restored field by field (also with an `until` extension)', async () => {
    const { hold, start } = await holdWithSeats(2)
    const before = await reload(hold.id)
    const to = new Date(start.getTime() + 3 * 86_400_000)
    // what the partner action does: snapshot, then convert in place
    await prisma.reservation.update({
      where: { id: hold.id },
      data: {
        status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), to, paymentAmount: 60, guestName: 'Walk-in guest',
        collectRollback: restoreHoldMarker(before!) as never,
      },
    })
    expect((await applyTransition(hold.id, 'collect.start', collectOpts)).outcome).toBe('applied')
    expect(await applyTransition(hold.id, 'collect.abandon')).toMatchObject({ data: { paymentStatus: 'rolled-back', rollback: 'restored' } })
    const after = await reload(hold.id)
    expect(after).toMatchObject({
      status: 'held', operationalStatus: 'expected', paymentRef: null, guestServiceFee: null, anonId: null,
      checkedInAt: null, paymentAmount: before!.paymentAmount, guestName: 'Held for Ana', collectRollback: null,
    })
    expect(after!.to.getTime()).toBe(before!.to.getTime())
    expect(await prisma.inventoryItem.count({ where: { reservations: { some: { id: hold.id } } } })).toBe(2)
    await noMoney(hold.id)
    // replay on the restored hold: nothing to do, and the hold is untouched
    expect(await rollbackCollectWalkIn(hold.id)).toMatchObject({ status: 'not-collectable' })
    expect((await reload(hold.id))!.status).toBe('held')
  })

  it('whole hold + provider failure inside collect.start: the hold is restored', async () => {
    m.createError = new Error('stripe down')
    const { hold } = await holdWithSeats(1)
    const before = await reload(hold.id)
    await prisma.reservation.update({
      where: { id: hold.id },
      data: { status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentAmount: 10, collectRollback: restoreHoldMarker(before!) as never },
    })
    expect(await applyTransition(hold.id, 'collect.start', collectOpts)).toMatchObject({ outcome: 'effect-failed', rolledBack: 'restored' })
    expect(await reload(hold.id)).toMatchObject({ status: 'held', operationalStatus: 'expected', checkedInAt: null, paymentRef: null })
  })

  it('subset converted by card + fail: the split row is deleted and the seats are merged back into the hold', async () => {
    const { hold, items, start, end } = await holdWithSeats(3)
    const subset = [items[0]!.id]
    // what the partner action does: disconnect the subset, create the marked walk-in
    await prisma.reservation.update({ where: { id: hold.id }, data: { items: { disconnect: subset.map((id) => ({ id })) } } })
    const child = await createTestReservation(user.id, site.id, subset, {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
      paymentAmount: 10, from: start, to: end, collectRollback: mergeIntoHoldMarker(hold.id),
    })
    expect((await applyTransition(child.id, 'collect.start', collectOpts)).outcome).toBe('applied')
    expect(await applyTransition(child.id, 'collect.abandon')).toMatchObject({ data: { paymentStatus: 'rolled-back', rollback: 'merged' } })
    expect(await reload(child.id)).toBeNull()
    const seats = await prisma.inventoryItem.findMany({ where: { reservations: { some: { id: hold.id } } }, select: { id: true } })
    expect(seats.map((s) => s.id).sort()).toEqual(items.map((i) => i.id).sort())
    expect(await reload(hold.id)).toMatchObject({ status: 'held', operationalStatus: 'expected' })
  })

  it('subset whose parent hold is gone: the row is deleted and the seats are simply free', async () => {
    const { hold, items, start, end } = await holdWithSeats(2)
    await prisma.reservation.update({ where: { id: hold.id }, data: { items: { disconnect: [{ id: items[0]!.id }] } } })
    const child = await createTestReservation(user.id, site.id, [items[0]!.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
      paymentAmount: 10, from: start, to: end, collectRollback: mergeIntoHoldMarker(hold.id),
    })
    await prisma.reservation.delete({ where: { id: hold.id } })
    expect(await rollbackCollectWalkIn(child.id)).toEqual({ status: 'rolled-back', rollback: 'merged' })
    expect((await bookable([items[0]!.id])).outcome).toBe('created')
  })

  it('splitting a marked walk-in copies the marker onto the new row, so both parts roll back', async () => {
    const { r, items } = await cardWalkIn({ seats: 2, start: false })
    const split = await applyTransition(r.id, 'split.subset', { itemIds: [items[1]!.id] })
    expect(split.outcome).toBe('applied')
    if (split.outcome !== 'applied') return
    const child = await reload(split.newReservationId!)
    expect(parseCollectRollback(child!.collectRollback)).toEqual(FRESH_CARD_WALKIN_ROLLBACK)
    expect(await rollbackCollectWalkIn(r.id)).toMatchObject({ status: 'rolled-back' })
    expect(await rollbackCollectWalkIn(child!.id)).toMatchObject({ status: 'rolled-back' })
  })
})

describe('legacy rows (marker NULL) are unchanged', () => {
  it('abandon / pay.fail / start failure return to the unsettled walk-in; staff.settle still works', async () => {
    const a = await cardWalkIn({ marker: null })
    expect(await applyTransition(a.r.id, 'collect.abandon')).toMatchObject({ outcome: 'applied', data: { paymentStatus: 'cash' } })
    expect(await reload(a.r.id)).toMatchObject({ status: 'paid-in-cash', paymentRef: null, operationalStatus: 'walked-in' })
    expect(await rollbackCollectWalkIn(a.r.id)).toEqual({ status: 'unsettled' }) // no marker: nothing to undo

    expect((await applyTransition(a.r.id, 'collect.start', collectOpts)).outcome).toBe('applied')
    const ref = (await reload(a.r.id))!.paymentRef!
    markExpired(ref)
    expect(await applyTransition(a.r.id, 'pay.fail', { ref })).toMatchObject({ outcome: 'applied' })
    expect(await reload(a.r.id)).toMatchObject({ status: 'paid-in-cash', paymentRef: null })

    m.createError = new Error('stripe down')
    const res = await applyTransition(a.r.id, 'collect.start', collectOpts)
    expect(res).toMatchObject({ outcome: 'effect-failed' })
    expect((res as { rolledBack?: string }).rolledBack).toBeUndefined()
    expect(await reload(a.r.id)).toMatchObject({ status: 'paid-in-cash' })

    expect((await applyTransition(a.r.id, 'staff.settle', { amount: 10 })).outcome).toBe('applied')
    expect(await prisma.tillEntry.count({ where: { reservationId: a.r.id } })).toBe(1)
  })

  it('staff.settle on a MARKED unsettled walk-in clears the marker (it is paid in cash; nothing to roll back)', async () => {
    const { r } = await cardWalkIn({ start: false })
    expect((await applyTransition(r.id, 'staff.settle', { amount: 10 })).outcome).toBe('applied')
    expect(await reload(r.id)).toMatchObject({ collectRollback: null })
    expect(await rollbackCollectWalkIn(r.id)).toMatchObject({ status: 'not-collectable' })
  })
})

describe('interruption sweep', () => {
  it('(a) a marked unsettled walk-in older than the grace is rolled back; a young one and a legacy one are left', async () => {
    const old = await cardWalkIn({ start: false })
    const young = await cardWalkIn({ start: false })
    const legacy = await cardWalkIn({ start: false, marker: null })
    await ageRow(old.r.id, 10)
    await ageRow(legacy.r.id, 10)
    const res = await sweepCollectRollbacks({ siteId: site.id })
    expect(res).toMatchObject({ checked: 1, rolledBack: 1, errors: 0 })
    expect(await reload(old.r.id)).toBeNull()
    expect(await reload(young.r.id)).not.toBeNull()
    expect(await reload(legacy.r.id)).toMatchObject({ status: 'paid-in-cash' })
    expect(await sweepCollectRollbacks({ siteId: site.id })).toMatchObject({ checked: 0 }) // idempotent
  })

  it('(b) a stale marked collecting row: PAID confirms; unpaid is closed and rolled back; fresh and legacy rows are left', async () => {
    const paid = await cardWalkIn()
    const unpaid = await cardWalkIn()
    const fresh = await cardWalkIn()
    const legacy = await cardWalkIn({ marker: null })
    markPaid((await reload(paid.r.id))!.paymentRef!)
    for (const x of [paid, unpaid, legacy]) await ageRow(x.r.id, 40) // past the QR stale window
    const res = await sweepCollectRollbacks({ siteId: site.id })
    expect(res).toMatchObject({ checked: 2, confirmed: 1, rolledBack: 1, errors: 0 })
    expect(await reload(paid.r.id)).toMatchObject({ status: 'complete', collectRollback: null })
    expect(await reload(unpaid.r.id)).toBeNull()
    expect(m.expireCalls).toHaveLength(1)
    expect(await reload(fresh.r.id)).toMatchObject({ status: 'processing' })
    expect(await reload(legacy.r.id)).toMatchObject({ status: 'processing' }) // legacy: the existing sweeps own it
  })

  it('(b) a card-present (Tap to Pay) collect uses the shorter window and is closed through the terminal', async () => {
    const { start, end } = day()
    const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
    const r = await createTestReservation(user.id, site.id, [item.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
      paymentAmount: 10, from: start, to: end, collectRollback: FRESH_CARD_WALKIN_ROLLBACK,
    })
    await applyTransition(r.id, 'collect.start', { collect: { method: 'tap-to-pay' } })
    await ageRow(r.id, 12)
    expect(await sweepCollectRollbacks({ siteId: site.id })).toMatchObject({ checked: 1, rolledBack: 1 })
    expect(m.tapCancel).toHaveBeenCalled()
    expect(await reload(r.id)).toBeNull()
  })

  it('(b) an undecided tap (cancel cannot resolve) stays `processing` - never rolled back blind', async () => {
    m.tapCancel.mockResolvedValue('error')
    const { start, end } = day()
    const item = await createTestInventoryItem(user.id, site.id, { number: 1, price: 10 })
    const r = await createTestReservation(user.id, site.id, [item.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', checkedInAt: new Date(), paymentRef: null,
      paymentAmount: 10, from: start, to: end, collectRollback: FRESH_CARD_WALKIN_ROLLBACK,
    })
    await applyTransition(r.id, 'collect.start', { collect: { method: 'tap-to-pay' } })
    await ageRow(r.id, 12)
    expect(await sweepCollectRollbacks({ siteId: site.id })).toMatchObject({ checked: 1, processing: 1, rolledBack: 0 })
    expect(await reload(r.id)).toMatchObject({ status: 'processing' })
  })

  it('is bounded by `take` and scoped by `siteId`', async () => {
    const a = await cardWalkIn({ start: false })
    await ageRow(a.r.id, 10)
    const otherUser = await createTestUser()
    const otherSite = await createTestSite(otherUser.id, { type: 'paid', price: 10 })
    const item = await createTestInventoryItem(otherUser.id, otherSite.id, { number: 1 })
    const { start, end } = day()
    const b = await createTestReservation(otherUser.id, otherSite.id, [item.id], {
      status: 'paid-in-cash', operationalStatus: 'walked-in', paymentRef: null, paymentAmount: 10, from: start, to: end,
      collectRollback: FRESH_CARD_WALKIN_ROLLBACK,
    })
    await ageRow(b.id, 10)
    expect(await sweepCollectRollbacks({ siteId: site.id })).toMatchObject({ checked: 1, rolledBack: 1 })
    expect(await reload(b.id)).not.toBeNull() // other site untouched
    expect(await sweepCollectRollbacks({ take: 1 })).toMatchObject({ checked: 1, rolledBack: 1 })
  })
})
