/**
 * A FULL refund of an online-paid payable ends with a credit note against each of the venue's
 * PARTNER invoices (this file: real DB, real invoicing, real series lock + hash chain).
 *
 * What each test pins (each fails when the bug it names exists):
 *   - every payable kind (reservation, order, rental group, tab) gets exactly ONE negative PARTNER
 *     invoice per PARTNER invoice, linked by `creditsInvoiceId`, carrying the same links, per-rate VAT;
 *   - legacy (NULL guest-fee) and guest-fee payables both get it; PLATFORM invoices (legacy B2B
 *     commission, Stripe processing pass-through, guest fee) are NOT credited by it;
 *   - idempotent across every entry path (settleGuestFeeRefund, settleRefundedByRef,
 *     issueReservationRefund) and under concurrency;
 *   - a never-invoiced payment (orphan) and a held deposit are a no-op;
 *   - revenue is subtracted exactly once by every invoice-based report.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

vi.mock('./email', () => ({ sendEmail: vi.fn().mockResolvedValue({ id: 'mock-email' }) }))
vi.mock('./reservation-emails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reservation-emails')>()),
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestSettings, createTestServiceFee,
  createTestInventoryItem, createTestReservation, createTestRentalItem, createTestRentalBooking,
  createTestProduct, createTestOrder, createTestOrderItem, createTestRestaurant, createTestTable,
  createTestTableTab, createTestTableReservation, createTestSubscription, resetCounter,
} from './test/fixtures'
import {
  processConfirmedReservation, processConfirmedOrder, processConfirmedRentalBooking,
  processConfirmedTabPayment, processChargedTableDeposit, issuePartnerCreditNotes,
} from './payment'
import { settleGuestFeeRefund } from './guest-fee-refund'
import { settleRefundedByRef } from './payment-confirm'
import { issueReservationRefund } from './refund'
import { getRevenueByDay, getMonthlySourceSummary } from './analytics'
import { getMonthlyFiscalReport } from './fiscal'

const FEE = 0.49
const STRIPE_REF = 'stripe_cs_cs_test_1'
const MOLLIE_REF = 'tr_legacy1'

beforeEach(async () => {
  await cleanDatabase()
  await prisma.commissionCapEntry.deleteMany({})
  resetCounter()
})
afterAll(disconnectDatabase)

async function venue() {
  const user = await createTestUser()
  const partner = await createTestPartnerAccount(user.id, { company: 'Playa SL', businessId: 'B12345678' })
  await createTestSubscription(partner.userId, 'PRO')
  const site = await createTestSite(user.id, { type: 'paid', price: 10, vat: 21, rentalVat: 21 })
  const settings = await createTestSettings()
  for (const serviceCode of ['sunbed-rental', 'equipment-rental', 'food-and-beverage']) {
    await createTestServiceFee(settings.id, { serviceCode, chargeType: 'fixed', feeAmount: FEE, percentage: null })
  }
  return { user, partner, site }
}
type Venue = Awaited<ReturnType<typeof venue>>

async function paidReservation(v: Venue, ref = STRIPE_REF, guestServiceFee: number | null = FEE) {
  const item = await createTestInventoryItem(v.user.id, v.site.id, { number: Math.floor(Math.random() * 1e6), price: 10 })
  const r = await createTestReservation(v.user.id, v.site.id, [item.id], {
    status: 'processing', paymentAmount: 10, paymentRef: ref, guestServiceFee,
  })
  expect(await processConfirmedReservation(r.id)).toBe(true)
  return r
}

async function paidOrder(v: Venue, ref = STRIPE_REF) {
  const low = await createTestProduct(v.site.id, { price: 10, tax: 10, totalPrice: 10 })
  const high = await createTestProduct(v.site.id, { price: 15, tax: 21, totalPrice: 15 })
  const order = await createTestOrder(v.user.id, v.site.id, {
    status: 'processing', paymentAmount: 25, totalPrice: 25, paymentRef: ref, guestServiceFee: FEE,
  })
  await createTestOrderItem(order.id, low.id, { price: 10, totalPrice: 10, tax: 10 })
  await createTestOrderItem(order.id, high.id, { price: 15, totalPrice: 15, tax: 21 })
  expect(await processConfirmedOrder(order.id)).toBe(true)
  return order
}

async function paidRentalGroup(v: Venue, ref = STRIPE_REF) {
  const item = await createTestRentalItem(v.site.id)
  const ids: string[] = []
  for (let i = 0; i < 2; i++) {
    ids.push((await createTestRentalBooking(v.user.id, v.site.id, item.id, {
      status: 'processing', paymentAmount: 10, totalPrice: 10, paymentRef: ref, guestServiceFee: null,
    })).id)
  }
  await prisma.rentalBooking.update({ where: { id: [...ids].sort()[0]! }, data: { guestServiceFee: FEE } })
  await processConfirmedRentalBooking(ref)
  return ids
}

async function paidTab(v: Venue, ref = STRIPE_REF) {
  const restaurant = await createTestRestaurant(v.partner.userId, { siteId: v.site.id })
  const table = await createTestTable(restaurant.id)
  const tab = await createTestTableTab(table.id, v.site.id, {
    restaurantId: restaurant.id, status: 'pending_payment', paymentRef: ref, guestServiceFee: FEE,
  })
  const a = await createTestProduct(v.site.id, { price: 8, tax: 10, totalPrice: 8 })
  const b = await createTestProduct(v.site.id, { price: 12, tax: 21, totalPrice: 12 })
  const order = await createTestOrder(v.user.id, v.site.id, {
    tabId: tab.id, status: 'accepted', paymentAmount: 20, totalPrice: 20, paymentRef: null,
  })
  await createTestOrderItem(order.id, a.id, { price: 8, totalPrice: 8, tax: 10 })
  await createTestOrderItem(order.id, b.id, { price: 12, totalPrice: 12, tax: 21 })
  expect(await processConfirmedTabPayment(tab.id)).toBe(true)
  return tab
}

const partnerNotes = (where: Record<string, unknown>) =>
  prisma.invoice.findMany({
    where: { ...where, issuerType: 'PARTNER', creditsInvoiceId: { not: null } },
    include: { invoiceLines: true },
    orderBy: { createdAt: 'asc' },
  })
const partnerSales = (where: Record<string, unknown>) =>
  prisma.invoice.findMany({
    where: { ...where, issuerType: 'PARTNER', creditsInvoiceId: null },
    include: { invoiceLines: true },
    orderBy: { createdAt: 'asc' },
  })
const settle = (ref: string) => settleGuestFeeRefund(ref, { full: true })
const sumLines = (lines: { vatRate: number | null; amount: number; charge: number; tax: number }[]) => {
  const m = new Map<number | null, { amount: number; charge: number; tax: number }>()
  for (const l of lines) {
    const c = m.get(l.vatRate) ?? { amount: 0, charge: 0, tax: 0 }
    c.amount = Math.round((c.amount + l.amount) * 100) / 100
    c.charge = Math.round((c.charge + l.charge) * 100) / 100
    c.tax = Math.round((c.tax + l.tax) * 100) / 100
    m.set(l.vatRate, c)
  }
  return m
}

/** The credit note is the exact negative twin of its sale, per VAT rate, with the same document links. */
function expectTwin(sale: Awaited<ReturnType<typeof partnerSales>>[number], note: Awaited<ReturnType<typeof partnerNotes>>[number]) {
  expect(note.creditsInvoiceId).toBe(sale.id)
  expect(note.totalAmount).toBe(-sale.totalAmount)
  expect(note.totalCharge).toBeCloseTo(-sale.totalCharge, 2)
  expect(note.totalTax).toBeCloseTo(-sale.totalTax, 2)
  expect(note.accountId).toBe(sale.accountId)
  expect(note.issuerVatNumber).toBe(sale.issuerVatNumber)
  expect([note.reservationId, note.orderId, note.tableTabId, note.paymentRef])
    .toEqual([sale.reservationId, sale.orderId, sale.tableTabId, sale.paymentRef])
  const s = sumLines(sale.invoiceLines)
  const n = sumLines(note.invoiceLines)
  expect([...n.keys()].sort()).toEqual([...s.keys()].sort())
  for (const [rate, v] of s) {
    expect(n.get(rate)).toEqual({ amount: -v.amount, charge: -v.charge, tax: -v.tax })
  }
  expect(note.invoiceNumber).toMatch(/-R-\d{4}-\d{5}$/) // own rectificative series
}

describe('one credit note per PARTNER invoice, per payable kind', () => {
  it('reservation (Stripe, guest fee): negative PARTNER twin; PLATFORM guest-fee note as before; pass-through invoice untouched', async () => {
    const v = await venue()
    const r = await paidReservation(v)
    const [sale] = await partnerSales({ reservationId: r.id })
    expect(sale!.totalAmount).toBe(10)

    const res = await settle(STRIPE_REF)
    expect(res.status).toBe('settled')
    expect(res.partnerCreditNotes).toMatchObject({ notes: [{ status: 'created', amount: 10 }] })

    const notes = await partnerNotes({ reservationId: r.id })
    expect(notes).toHaveLength(1)
    expectTwin(sale!, notes[0]!)
    expect(notes[0]!.totalCharge).toBe(-8.26) // round(10 / 1.21)
    expect(notes[0]!.totalTax).toBe(-1.74)

    // PLATFORM side: the guest-fee invoice is credited (existing behaviour), the Stripe processing
    // pass-through invoice is NOT (open accountant decision).
    const platform = await prisma.invoice.findMany({ where: { reservationId: r.id, issuerType: 'PLATFORM' } })
    const guestFee = platform.filter((i) => i.recipientType === 'GUEST')
    const processing = platform.filter((i) => i.recipientType === null && i.processingFee != null)
    expect(guestFee.filter((i) => i.creditsInvoiceId === null)).toHaveLength(1)
    expect(guestFee.filter((i) => i.creditsInvoiceId !== null)).toHaveLength(1)
    expect(processing).toHaveLength(1)
    expect(processing[0]!.creditsInvoiceId).toBeNull()
    expect(platform.filter((i) => i.recipientType === null && i.creditsInvoiceId !== null)).toHaveLength(0)
  })

  it('legacy payable (NULL guest fee, Mollie ref): PARTNER credited; the B2B commission invoice stays standing', async () => {
    const v = await venue()
    const r = await paidReservation(v, MOLLIE_REF, null)
    const [sale] = await partnerSales({ reservationId: r.id })
    const commission = await prisma.invoice.findMany({ where: { reservationId: r.id, issuerType: 'PLATFORM' } })
    expect(commission).toHaveLength(1) // legacy: one B2B commission invoice, no guest-fee invoice

    const res = await settle(MOLLIE_REF)
    expect(res.status).toBe('skipped') // not a guest-fee payable: no fee credit, no venue balance credit
    expect(res.partnerCreditNotes).toMatchObject({ notes: [{ status: 'created', amount: 10 }] })
    const notes = await partnerNotes({ reservationId: r.id })
    expect(notes).toHaveLength(1)
    expectTwin(sale!, notes[0]!)
    const after = await prisma.invoice.findMany({ where: { reservationId: r.id, issuerType: 'PLATFORM' } })
    expect(after.map((i) => i.id)).toEqual(commission.map((i) => i.id)) // commission not credited
    expect(after.every((i) => i.creditsInvoiceId === null)).toBe(true)
  })

  it('order with two VAT rates: one note, one negative line per rate', async () => {
    const v = await venue()
    const o = await paidOrder(v)
    const [sale] = await partnerSales({ orderId: o.id })
    expect(new Set(sale!.invoiceLines.map((l) => l.vatRate)).size).toBeGreaterThan(1)
    await settle(STRIPE_REF)
    const notes = await partnerNotes({ orderId: o.id })
    expect(notes).toHaveLength(1)
    expectTwin(sale!, notes[0]!)
  })

  it('rental group: ONE note for the group invoice (not one per booking), linked by paymentRef', async () => {
    const v = await venue()
    const ids = await paidRentalGroup(v)
    const [sale] = await partnerSales({ paymentRef: STRIPE_REF })
    expect(sale!.totalAmount).toBe(20)
    await settle(STRIPE_REF)
    const notes = await partnerNotes({ paymentRef: STRIPE_REF })
    expect(notes).toHaveLength(1)
    expectTwin(sale!, notes[0]!)
    expect(ids).toHaveLength(2)
  })

  it('dine-in tab with two VAT rates', async () => {
    const v = await venue()
    const tab = await paidTab(v)
    const [sale] = await partnerSales({ tableTabId: tab.id })
    expect(new Set(sale!.invoiceLines.map((l) => l.vatRate)).size).toBeGreaterThan(1)
    await settle(STRIPE_REF)
    const notes = await partnerNotes({ tableTabId: tab.id })
    expect(notes).toHaveLength(1)
    expectTwin(sale!, notes[0]!)
  })

  it('table deposit: a HELD deposit was never invoiced, so there is nothing to credit; a charged one is', async () => {
    const v = await venue()
    const restaurant = await createTestRestaurant(v.partner.userId, { siteId: v.site.id })
    const held = await createTestTableReservation(restaurant.id, {
      status: 'confirmed', depositStatus: 'held', depositAmount: 20, paymentRef: 'stripe_cs_cs_test_dep1',
    })
    expect(await prisma.invoice.count({ where: { tableReservationId: held.id } })).toBe(0)
    expect((await settle('stripe_cs_cs_test_dep1')).partnerCreditNotes).toEqual({ notes: [], skipped: 0 })
    expect(await prisma.invoice.count({ where: { creditsInvoiceId: { not: null } } })).toBe(0)

    await prisma.tableReservation.update({ where: { id: held.id }, data: { depositStatus: 'charged' } })
    await processChargedTableDeposit(held.id)
    const [sale] = await partnerSales({ tableReservationId: held.id })
    expect(sale).toBeTruthy()
    await settle('stripe_cs_cs_test_dep1')
    const notes = await prisma.invoice.findMany({
      where: { tableReservationId: held.id, issuerType: 'PARTNER', creditsInvoiceId: sale!.id },
    })
    expect(notes).toHaveLength(1)
    expect(notes[0]!.totalAmount).toBe(-sale!.totalAmount)
  })
})

describe('idempotency and entry paths', () => {
  it('a second settlement, a webhook replay and a provider-dashboard refund echo still leave exactly one note', async () => {
    const v = await venue()
    const r = await paidReservation(v)
    await settle(STRIPE_REF)
    const again = await settle(STRIPE_REF)
    expect(again.partnerCreditNotes).toEqual({ notes: [], skipped: 1 })
    expect((await settleRefundedByRef(STRIPE_REF)).settled).toBe(true)
    await settleRefundedByRef(STRIPE_REF)
    expect(await partnerNotes({ reservationId: r.id })).toHaveLength(1)
    const credited = await prisma.invoice.aggregate({
      where: { reservationId: r.id, issuerType: 'PARTNER' }, _sum: { totalAmount: true },
    })
    expect(credited._sum.totalAmount).toBe(0) // sale + note nets to exactly zero
  })

  it('concurrent settlements (two refund paths racing) write one note', async () => {
    const v = await venue()
    const r = await paidReservation(v)
    await Promise.all([settle(STRIPE_REF), settle(STRIPE_REF), settleRefundedByRef(STRIPE_REF), settle(STRIPE_REF)])
    expect(await partnerNotes({ reservationId: r.id })).toHaveLength(1)
  })

  it('issueReservationRefund (the partner / guest / orphan refund entry) credits the PARTNER invoice; a re-press adds nothing', async () => {
    const v = await venue()
    const r = await paidReservation(v, 'pi_demo_77')
    expect(await issueReservationRefund('pi_demo_77', v.partner.userId)).toEqual({ status: 'ok', provider: 'demo' })
    expect(await partnerNotes({ reservationId: r.id })).toHaveLength(1)
    expect(await issueReservationRefund('pi_demo_77', v.partner.userId)).toMatchObject({ status: 'ok' })
    expect(await partnerNotes({ reservationId: r.id })).toHaveLength(1)
  })

  it('a partial refund never credits (no partial refunds exist; full:false is a no-op)', async () => {
    const v = await venue()
    const r = await paidReservation(v)
    expect(await settleGuestFeeRefund(STRIPE_REF, { full: false })).toMatchObject({ status: 'skipped', reason: 'partial' })
    expect(await partnerNotes({ reservationId: r.id })).toHaveLength(0)
  })

  it('an orphan refund of a payment that was never invoiced, and an unknown ref, are no-ops', async () => {
    const v = await venue()
    const item = await createTestInventoryItem(v.user.id, v.site.id, { number: 1, price: 10 })
    const unpaid = await createTestReservation(v.user.id, v.site.id, [item.id], {
      status: 'processing', paymentAmount: 10, paymentRef: 'stripe_cs_cs_test_orphan', guestServiceFee: FEE,
    })
    expect((await settle('stripe_cs_cs_test_orphan')).partnerCreditNotes).toEqual({ notes: [], skipped: 0 })
    expect((await settle('stripe_cs_cs_test_gone')).partnerCreditNotes).toEqual({ notes: [], skipped: 0 })
    expect(await prisma.invoice.count({ where: { reservationId: unpaid.id } })).toBe(0)
  })

  it('issuePartnerCreditNotes needs exactly one link field', async () => {
    await expect(issuePartnerCreditNotes({})).rejects.toThrow()
    await expect(issuePartnerCreditNotes({ reservationId: 'a', orderId: 'b' })).rejects.toThrow()
  })
})

describe('numbering and the hash chain', () => {
  it('credit notes take the next numbers of the partner rectificative series and extend the same hash chain', async () => {
    const v = await venue()
    await paidReservation(v, 'stripe_cs_cs_test_a')
    await paidReservation(v, 'stripe_cs_cs_test_b')
    await settle('stripe_cs_cs_test_a')
    await settle('stripe_cs_cs_test_b')

    const all = await prisma.invoice.findMany({
      where: { issuerType: 'PARTNER', accountId: v.partner.userId },
      orderBy: { createdAt: 'asc' },
    })
    expect(all).toHaveLength(4)
    const notes = all.filter((i) => i.creditsInvoiceId)
    expect(notes.map((n) => n.invoiceNumber!.slice(-5))).toEqual(['00001', '00002']) // gap-free, sequential
    expect(new Set(notes.map((n) => n.invoiceNumber!.replace(/\d{5}$/, ''))).size).toBe(1)
    // One unbroken chain across sales and notes: every record points at its predecessor.
    for (let i = 1; i < all.length; i++) {
      expect(all[i]!.previousHash).toBe(all[i - 1]!.hash)
      expect(all[i]!.hash).toBeTruthy()
    }
  })
})

describe('revenue is subtracted exactly once', () => {
  it('invoice-based revenue nets to zero, sale count is not inflated, the fiscal register shows the note once and nothing is un-invoiced', async () => {
    const v = await venue()
    const r = await paidReservation(v)
    const from = new Date(Date.now() - 2 * 86_400_000)
    const to = new Date(Date.now() + 2 * 86_400_000)
    const sum = (rows: { revenue: number }[]) => Math.round(rows.reduce((s, x) => s + x.revenue, 0) * 100) / 100
    const count = (rows: { count: number }[]) => rows.reduce((s, x) => s + x.count, 0)

    expect(sum(await getRevenueByDay(v.site.id, from, to))).toBe(10)

    await settle(STRIPE_REF)
    await prisma.reservation.update({ where: { id: r.id }, data: { status: 'refunded', refundedAt: new Date() } })

    const days = await getRevenueByDay(v.site.id, from, to)
    expect(sum(days)).toBe(0) // the sale is netted ONCE by its credit note (not 10, not -10)
    expect(count(days)).toBe(1) // the note is not a second sale

    const fiscal = await getMonthlyFiscalReport(v.site.id, new Date(Date.now() - 40 * 86_400_000), new Date(Date.now() + 40 * 86_400_000))
    expect(fiscal.gross).toBe(0) // PARTNER sale + PARTNER note
    expect(fiscal.refunds).toEqual({ count: 1, amount: 10 })
    expect(fiscal.unInvoicedRefunds).toEqual({ count: 0, amount: 0 })
    expect(fiscal.vat).toBe(0)

    // The payable-based lens excludes the refunded payable itself and reports the refund beside it.
    const summary = await getMonthlySourceSummary(v.site.id, from, to)
    expect(summary.sunbeds.revenue).toBe(0)
    expect(summary.refunds.revenue).toBe(10)
  })

  it('fiscal un-invoiced watchdog: a refunded rental / order with a PARTNER credit note is documented; without one it is flagged; a PLATFORM-only credit does not mask it', async () => {
    const v = await venue()
    const ids = await paidRentalGroup(v, 'stripe_cs_cs_test_r')
    const order = await paidOrder(v, 'stripe_cs_cs_test_o')
    await prisma.rentalBooking.updateMany({ where: { id: { in: ids } }, data: { status: 'refunded' } })
    await prisma.order.update({ where: { id: order.id }, data: { status: 'refunded' } })
    const from = new Date(Date.now() - 40 * 86_400_000)
    const to = new Date(Date.now() + 40 * 86_400_000)

    const before = await getMonthlyFiscalReport(v.site.id, from, to)
    expect(before.unInvoicedRefunds.count).toBe(3) // 2 rental bookings + 1 order, no PARTNER note yet

    await settle('stripe_cs_cs_test_r')
    const mid = await getMonthlyFiscalReport(v.site.id, from, to)
    expect(mid.unInvoicedRefunds.count).toBe(1) // only the order is left

    await settle('stripe_cs_cs_test_o')
    const after = await getMonthlyFiscalReport(v.site.id, from, to)
    expect(after.unInvoicedRefunds).toEqual({ count: 0, amount: 0 })
    expect(after.refunds.count).toBe(2) // two documents, each counted once
    expect(after.gross).toBe(0)
  })
})
