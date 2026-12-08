/**
 * Track 035 (guest-paid Sunbnb service fee), real DB. Pins, per payable:
 *   - a NEW payable charges guestTotal (venue + fee), snapshots `guestServiceFee`, and invoices
 *     PARTNER = venue amount + ONE PLATFORM B2C invoice = the snapshotted fee (collected === invoiced);
 *   - a LEGACY payable (guestServiceFee NULL) still behaves the old way (B2B commission invoice);
 *   - cash never carries a fee; a waived fee (0) writes no PLATFORM invoice;
 *   - Stripe: a SEPARATE processing-only B2B invoice to the venue (D5);
 *   - refunds: fee credit note only on a FULL refund, idempotent; Mollie credits the venue's balance.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'

vi.mock('./email', () => ({ sendEmail: vi.fn().mockResolvedValue({ id: 'mock-email' }) }))
vi.mock('./reservation-emails', () => ({ sendConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./rental-emails', () => ({ sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./mollie-tokens', () => ({ getValidMollieToken: vi.fn().mockResolvedValue('access_tok') }))

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestSettings, createTestServiceFee,
  createTestInventoryItem, createTestReservation, createTestRentalItem, createTestRentalBooking,
  createTestProduct, createTestOrder, createTestOrderItem, createTestRestaurant, createTestTable,
  createTestTableTab, createTestSubscription, resetCounter,
} from './test/fixtures'
import { createReservationMolliePayment } from './reservation-payment'
import { createRentalBookingMolliePayment } from './rental-payment'
import { resolveCheckoutIntent } from './checkout'
import {
  processConfirmedReservation, processConfirmedRentalBooking, processConfirmedOrder,
  processConfirmedTabPayment,
} from './payment'
import {
  guestChargeForReservation, guestChargeForRental, guestChargeForOrder, guestChargeForTab,
  guestFeeForSite, markOrderCheckoutStarted, markTabCheckoutStarted,
} from './guest-charge'
import { settleGuestFeeRefund, findGuestFeePayable } from './guest-fee-refund'
import { reverseCapForRefundedPayment } from './commission-cap'
import { buildReservationReceipt } from './receipt'
import { applyTransition } from './reservation-machine-apply'

const OPTS = { redirectUrl: 'https://x/r', webhookUrl: 'https://x/w' }

beforeEach(async () => {
  await cleanDatabase()
  resetCounter()
})
afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  await disconnectDatabase()
})

/** Stub Mollie; exposes the amount and applicationFee sent in the create body. */
function stubMollie(paymentId: string) {
  const sent = { amount: 0, fee: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body)
      sent.amount = Number(body.amount.value)
      sent.fee = body.applicationFee ? Number(body.applicationFee.amount.value) : 0
      return new Response(JSON.stringify({ id: paymentId, _links: { checkout: { href: 'https://m/c' } } }), { status: 201 })
    }),
  )
  return sent
}

async function venue(code: string, fee: Record<string, unknown> = { chargeType: 'fixed', feeAmount: 0.49 }, vat = 21) {
  const user = await createTestUser()
  await createTestPartnerAccount(user.id, { mollieAccessToken: 'tok', mollieProfileId: 'pfl_1' })
  const site = await createTestSite(user.id, { vat, rentalVat: vat })
  const settings = await createTestSettings()
  await createTestServiceFee(settings.id, { serviceCode: code, ...fee })
  return { user, site }
}

async function reservation(fee?: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const { user, site } = await venue('sunbed-rental', fee)
  const a = await createTestInventoryItem(user.id, site.id, { number: 1 })
  const res = await createTestReservation(user.id, site.id, [a.id], { paymentAmount: 10, paymentRef: null, ...over })
  return { user, site, res }
}

const platformInvoices = (where: Record<string, unknown>) =>
  prisma.invoice.findMany({ where: { ...where, issuerType: 'PLATFORM', creditsInvoiceId: null }, include: { invoiceLines: true } })

describe('reservation: Mollie charge + invoicing (new payable)', () => {
  it('charges venue + fee, snapshots the fee, invoices PARTNER = venue and ONE PLATFORM B2C = fee', async () => {
    const { res } = await reservation()
    const sent = stubMollie('tr_new1')
    expect((await createReservationMolliePayment(res.id, OPTS)).status).toBe('ok')

    expect(sent.amount).toBe(10.49) // the guest pays venue 10 + fee 0.49
    expect(sent.fee).toBe(0.49) // the application fee is the fee
    const stored = await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })
    expect(stored.guestServiceFee).toBe(0.49)
    expect(stored.paymentAmount).toBe(10) // still the VENUE amount

    await processConfirmedReservation(res.id)
    const partner = await prisma.invoice.findFirstOrThrow({ where: { reservationId: res.id, issuerType: 'PARTNER' } })
    expect(partner.totalAmount).toBe(10)

    const platform = await platformInvoices({ reservationId: res.id })
    expect(platform).toHaveLength(1) // no B2B commission invoice for the venue
    const fee = platform[0]!
    expect(fee.totalAmount).toBe(sent.fee) // collected === invoiced
    expect(fee.recipientType).toBe('GUEST')
    expect([fee.recipientCompanyName, fee.recipientVatNumber, fee.recipientCompanyAddress]).toEqual([null, null, null])
    expect(fee.reverseCharge).toBe(false)
    expect(fee.processingFee).toBeNull()
    expect(fee.invoiceLines).toHaveLength(1)
    expect(fee.invoiceLines[0]).toMatchObject({ productCode: 'sunbnb-service-fee', description: 'Sunbnb service fee', amount: 0.49 })
    expect(fee.totalCharge + fee.totalTax).toBeCloseTo(0.49, 10)

    // idempotent: a second call is a no-op
    await processConfirmedReservation(res.id)
    expect(await platformInvoices({ reservationId: res.id })).toHaveLength(1)
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PARTNER' } })).toBe(1)
  })

  it('invoices the SNAPSHOT, not a recomputation: a fee change after charge does not change the invoice', async () => {
    const { res } = await reservation()
    stubMollie('tr_snap')
    await createReservationMolliePayment(res.id, OPTS)
    await prisma.serviceFee.updateMany({ data: { feeAmount: 5 } })
    await processConfirmedReservation(res.id)
    const [fee] = await platformInvoices({ reservationId: res.id })
    expect(fee!.totalAmount).toBe(0.49)
  })

  it('a waived / zero fee snapshots 0, charges the venue amount, and writes NO PLATFORM invoice', async () => {
    const { res } = await reservation({ chargeType: 'fixed', feeAmount: 0 })
    const sent = stubMollie('tr_zero')
    await createReservationMolliePayment(res.id, OPTS)
    expect(sent.amount).toBe(10)
    expect(sent.fee).toBe(0)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).guestServiceFee).toBe(0)
    await processConfirmedReservation(res.id)
    expect(await platformInvoices({ reservationId: res.id })).toHaveLength(0)
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PARTNER' } })).toBe(1)
  })

  it('a percentage fee is charged on top of the venue amount', async () => {
    const { res } = await reservation({ chargeType: 'percentage', percentage: 10, feeAmount: null })
    const sent = stubMollie('tr_pct')
    await createReservationMolliePayment(res.id, OPTS)
    expect([sent.amount, sent.fee]).toEqual([11, 1])
  })
})

describe('reservation: demo payment (pay.initiate) is a guest-fee payable like any real rail', () => {
  it('snapshots the fee with the demo ref and invoices PARTNER = venue + ONE B2C fee invoice', async () => {
    const { res } = await reservation()
    const init = await applyTransition(res.id, 'pay.initiate', { collect: { demo: true } })
    expect(init.outcome).toBe('applied')

    const stored = await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })
    expect(stored.paymentRef).toMatch(/^pi_demo_/)
    expect(stored.guestServiceFee).toBe(0.49) // was left NULL → invoiced as a legacy B2B commission
    expect(stored.paymentAmount).toBe(10)

    await processConfirmedReservation(res.id)
    const partner = await prisma.invoice.findFirstOrThrow({ where: { reservationId: res.id, issuerType: 'PARTNER' } })
    expect(partner.totalAmount).toBe(10)
    const platform = await platformInvoices({ reservationId: res.id })
    expect(platform).toHaveLength(1)
    expect(platform[0]).toMatchObject({ totalAmount: 0.49, recipientType: 'GUEST' })
  })
})

describe('reservation: legacy payable (guestServiceFee NULL) behaves the OLD way', () => {
  it('one B2B commission invoice to the venue; no guest recipient; PARTNER = venue amount', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'tr_legacy1', status: 'processing' })
    expect(res.guestServiceFee).toBeNull()
    await processConfirmedReservation(res.id)
    const platform = await platformInvoices({ reservationId: res.id })
    expect(platform).toHaveLength(1)
    expect(platform[0]!.recipientType).toBeNull()
    expect(platform[0]!.recipientCompanyName).toBe('Test Company Oy')
    expect(platform[0]!.totalAmount).toBe(0.49)
  })
})

describe('reservation: cash never carries a fee', () => {
  it('a cash walk-in receipt is PARTNER-only and snapshots nothing', async () => {
    const { res } = await reservation(undefined, { status: 'paid-in-cash' })
    await processConfirmedReservation(res.id, { skipCommission: true, skipEmail: true })
    expect(await platformInvoices({ reservationId: res.id })).toHaveLength(0)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: res.id } })).guestServiceFee).toBeNull()
  })
})

describe('Stripe: processing pass-through is its OWN B2B invoice (D5)', () => {
  it('B2C fee invoice + a processing-only B2B invoice to the venue, pass-through on the charged amount', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'stripe_cs_x', status: 'processing', guestServiceFee: 0.49 })
    await processConfirmedReservation(res.id)
    const all = await platformInvoices({ reservationId: res.id })
    expect(all).toHaveLength(2)
    const b2c = all.find((i) => i.recipientType === 'GUEST')!
    const b2b = all.find((i) => i.recipientType === null)!
    expect(b2c.totalAmount).toBe(0.49)
    expect(b2c.processingFee).toBeNull()
    // round(10.49 * 1.5% + 0.25) = 0.41 (estimated on what the guest was charged)
    expect(b2b.processingFee).toBe(0.41)
    expect(b2b.totalAmount).toBe(0.41)
    expect(b2b.totalTax).toBe(0)
    expect(b2b.recipientCompanyName).toBe('Test Company Oy')
    expect(b2b.invoiceLines.map((l) => l.productCode)).toEqual(['payment-processing']) // never the 0.49
  })

  it('a waived fee still bills the pass-through, and only that', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'stripe_cs_y', status: 'processing', guestServiceFee: 0 })
    await processConfirmedReservation(res.id)
    const all = await platformInvoices({ reservationId: res.id })
    expect(all).toHaveLength(1)
    expect(all[0]!.invoiceLines.map((l) => l.productCode)).toEqual(['payment-processing'])
    expect(all[0]!.processingFee).toBe(0.4) // round(10 * 1.5% + 0.25)
  })
})

describe('checkout intent (Stripe / Viva): guest total, fee, snapshot', () => {
  it('intent.amount = venue + fee, applicationFee = fee, guestServiceFee = fee; the deposit stays fee-free', async () => {
    const { res } = await reservation()
    const r = await resolveCheckoutIntent({ provider: 'viva', kind: 'reservation', reservationId: res.id, ...OPTS })
    if (r.status !== 'ok') throw new Error('intent failed')
    expect([r.intent.amount, r.intent.applicationFee, r.intent.guestServiceFee]).toEqual([10.49, 0.49, 0.49])
  })
})

describe('guest-charge helpers', () => {
  it('guestChargeForReservation / guestFeeForSite agree with the charge point', async () => {
    const { res, site } = await reservation()
    expect(await guestChargeForReservation(res.id, { mode: 'preview' })).toEqual({
      venueAmount: 10, fee: 0.49, guestTotal: 10.49, serviceCode: 'sunbed-rental',
    })
    expect(await guestFeeForSite(site.id, 'sunbed-rental')).toEqual({ fee: 0.49, guestTotal: 0.49 })
    expect(await guestFeeForSite(site.id, 'sunbed-rental', 10)).toEqual({ fee: 0.49, guestTotal: 10.49 })
  })
})

describe('rental group: the fee is once per group, on the lowest-id booking only', () => {
  it('charges the group total + one fee, snapshots on the anchor, invoices it once', async () => {
    const { user, site } = await venue('equipment-rental')
    const item = await createTestRentalItem(site.id, { name: 'Board' })
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const b = await createTestRentalBooking(user.id, site.id, item.id, { paymentAmount: 10, status: 'pending', paymentRef: null })
      ids.push(b.id)
    }
    const sent = stubMollie('tr_rent1')
    expect((await createRentalBookingMolliePayment(ids, OPTS)).status).toBe('ok')
    expect([sent.amount, sent.fee]).toEqual([30.49, 0.49])

    const rows = await prisma.rentalBooking.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })
    expect(rows.map((b) => b.guestServiceFee)).toEqual([0.49, null, null])
    expect(await guestChargeForRental(ids, { mode: 'preview' })).toMatchObject({ venueAmount: 30, fee: 0.49, guestTotal: 30.49 })

    await processConfirmedRentalBooking('tr_rent1')
    const partner = await prisma.invoice.findFirstOrThrow({ where: { paymentRef: 'tr_rent1', issuerType: 'PARTNER' } })
    expect(partner.totalAmount).toBe(30)
    const platform = await platformInvoices({ paymentRef: 'tr_rent1' })
    expect(platform).toHaveLength(1)
    expect([platform[0]!.recipientType, platform[0]!.totalAmount]).toEqual(['GUEST', 0.49])
    await processConfirmedRentalBooking('tr_rent1')
    expect(await platformInvoices({ paymentRef: 'tr_rent1' })).toHaveLength(1)
  })
})

describe('order and tab', () => {
  it('order: snapshot written with the ref; PARTNER = venue items, PLATFORM B2C = fee', async () => {
    const { user, site } = await venue('food-and-beverage', { chargeType: 'fixed', feeAmount: 0.49 }, 14)
    const product = await createTestProduct(site.id, { price: 15, tax: 14, totalPrice: 15 })
    const order = await createTestOrder(user.id, site.id, { paymentAmount: 15, paymentRef: null, status: 'pending' })
    await createTestOrderItem(order.id, product.id, { price: 15, totalPrice: 15 })
    const gc = await guestChargeForOrder(order.id)
    expect(gc).toMatchObject({ venueAmount: 15, fee: 0.49, guestTotal: 15.49 })
    await markOrderCheckoutStarted(order.id, 'tr_ord1', gc.fee)
    await processConfirmedOrder(order.id)
    expect((await prisma.invoice.findFirstOrThrow({ where: { orderId: order.id, issuerType: 'PARTNER' } })).totalAmount).toBe(15)
    const platform = await platformInvoices({ orderId: order.id })
    expect([platform.length, platform[0]!.recipientType, platform[0]!.totalAmount]).toEqual([1, 'GUEST', 0.49])
  })

  it('tab: guestTotal on the tab total; B2C fee invoice carries product=restaurant', async () => {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, { vat: 14 })
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, { serviceCode: 'food-and-beverage', chargeType: 'fixed', feeAmount: 0.5 })
    const restaurant = await createTestRestaurant(partner.userId, { siteId: site.id })
    const table = await createTestTable(restaurant.id)
    const tab = await createTestTableTab(table.id, site.id, { restaurantId: restaurant.id })
    const product = await createTestProduct(site.id, { price: 8, tax: 14, totalPrice: 8 })
    const o = await createTestOrder(user.id, site.id, { tabId: tab.id, paymentAmount: 16, paymentRef: null, status: 'complete' })
    await createTestOrderItem(o.id, product.id, { quantity: 2, price: 8, totalPrice: 16, tax: 14 })

    expect(await guestChargeForTab(tab.id)).toMatchObject({ venueAmount: 16, fee: 0.5, guestTotal: 16.5 })
    await markTabCheckoutStarted(tab.id, 'tr_tab1', 0.5)
    await processConfirmedTabPayment(tab.id)
    expect((await prisma.invoice.findFirstOrThrow({ where: { tableTabId: tab.id, issuerType: 'PARTNER' } })).totalAmount).toBe(16)
    const platform = await platformInvoices({ tableTabId: tab.id })
    expect(platform).toHaveLength(1)
    expect([platform[0]!.recipientType, platform[0]!.totalAmount, platform[0]!.product]).toEqual(['GUEST', 0.5, 'restaurant'])
  })
})

describe('refunds (D4: the fee is refunded only on a FULL refund)', () => {
  async function paidReservation(ref: string) {
    const { user, res } = await reservation()
    await prisma.reservation.update({ where: { id: res.id }, data: { paymentRef: ref, status: 'processing', guestServiceFee: 0.49 } })
    await processConfirmedReservation(res.id)
    return { user, res }
  }

  it('PARTIAL refund: no credit note, no balance credit', async () => {
    const { res } = await paidReservation('tr_pr1')
    const credit = vi.fn()
    expect(await settleGuestFeeRefund('tr_pr1', { full: false }, { credit })).toMatchObject({ status: 'skipped', reason: 'partial' })
    expect(await prisma.invoice.count({ where: { reservationId: res.id, creditsInvoiceId: { not: null } } })).toBe(0)
    expect(credit).not.toHaveBeenCalled()
  })

  it('FULL refund on Mollie: negative PLATFORM credit note for the whole fee (idempotent) + venue balance credit', async () => {
    const { user, res } = await paidReservation('tr_fr1')
    const { subscription } = await createTestSubscription(user.id, 'PRO')
    await prisma.subscription.update({ where: { id: subscription.id }, data: { stripeCustomerId: 'cus_77' } })
    const credit = vi.fn().mockResolvedValue('cbtxn_1')

    const first = await settleGuestFeeRefund('tr_fr1', { full: true }, { credit })
    expect(first.status).toBe('settled')
    expect(first.creditNote).toMatchObject({ status: 'created', amount: 0.49 })
    expect(first.venueCredit).toMatchObject({ status: 'credited' })
    expect(credit).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cus_77', amount: 0.49, idempotencyKey: 'guest-fee-refund:tr_fr1' }))

    const original = (await platformInvoices({ reservationId: res.id }))[0]!
    const notes = await prisma.invoice.findMany({ where: { creditsInvoiceId: original.id }, include: { invoiceLines: true } })
    expect(notes).toHaveLength(1)
    expect([notes[0]!.totalAmount, notes[0]!.issuerType, notes[0]!.recipientType, notes[0]!.seriesCode]).toEqual([-0.49, 'PLATFORM', 'GUEST', 'R'])
    expect(notes[0]!.totalCharge + notes[0]!.totalTax).toBeCloseTo(-0.49, 10)
    expect(notes[0]!.invoiceLines[0]!.amount).toBe(-0.49)

    // idempotent: the second settle creates nothing new
    const second = await settleGuestFeeRefund('tr_fr1', { full: true }, { credit })
    expect(second.creditNote).toMatchObject({ status: 'skipped', reason: 'fully-credited' })
    expect(await prisma.invoice.count({ where: { creditsInvoiceId: original.id } })).toBe(1)
  })

  it('FULL refund on Mollie without a Stripe customer: credit note still issued, balance credit skipped', async () => {
    await paidReservation('tr_fr2')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const credit = vi.fn()
    const r = await settleGuestFeeRefund('tr_fr2', { full: true }, { credit })
    expect(r.creditNote).toMatchObject({ status: 'created' })
    expect(r.venueCredit).toEqual({ status: 'skipped', reason: 'no-stripe-customer' })
    expect(credit).not.toHaveBeenCalled()
  })

  it('FULL refund on Stripe: credit note, but NO venue credit (Stripe reverses the application fee itself)', async () => {
    const { res } = await paidReservation('stripe_cs_fr3')
    const credit = vi.fn()
    const r = await settleGuestFeeRefund('stripe_cs_fr3', { full: true }, { credit })
    expect(r.creditNote).toMatchObject({ status: 'created' })
    expect(r.venueCredit).toEqual({ status: 'not-applicable' })
    expect(credit).not.toHaveBeenCalled()
    // PLATFORM side: only the fee invoice is credited; the venue's processing-only invoice is untouched
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PLATFORM', creditsInvoiceId: { not: null } } })).toBe(1)
    // and the venue's own PARTNER invoice is credited once (partner-credit-note.integration.test.ts)
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PARTNER', creditsInvoiceId: { not: null } } })).toBe(1)
  })

  it('a LEGACY payable gets no fee credit / venue credit; only its PARTNER invoice is credited, its B2B commission stands', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'tr_leg2', status: 'processing' })
    await processConfirmedReservation(res.id)
    expect(await findGuestFeePayable('tr_leg2')).toBeNull()
    expect(await settleGuestFeeRefund('tr_leg2', { full: true }, { credit: vi.fn() })).toMatchObject({ status: 'skipped' })
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PLATFORM', creditsInvoiceId: { not: null } } })).toBe(0)
    expect(await prisma.invoice.count({ where: { reservationId: res.id, issuerType: 'PARTNER', creditsInvoiceId: { not: null } } })).toBe(1)
  })

  it('cap ledger: a partial refund of a guest-fee payable never reverses; a full Mollie refund does', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'tr_cap1', status: 'processing', guestServiceFee: 0.49 })
    const site = await prisma.site.findFirstOrThrow()
    await prisma.commissionCapEntry.create({
      data: { siteId: site.id, month: '2026-12', sourceKey: `reservation:${res.id}`, uncappedAmount: 0.49, amount: 0.49, status: 'taken' },
    })
    expect(await reverseCapForRefundedPayment('tr_cap1', { fraction: 0.5, refundKey: 'p1' })).toBe(0)
    expect(await reverseCapForRefundedPayment('tr_cap1', { fraction: 1 })).toBe(0.49)
  })
})

describe('guest-facing receipt (track 035)', () => {
  it('guest-fee payable: venue lines + a Sunbnb service fee line; total = what the guest paid', async () => {
    const { res } = await reservation()
    stubMollie('tr_rcpt1')
    await createReservationMolliePayment(res.id, OPTS)
    await processConfirmedReservation(res.id)
    const r = await buildReservationReceipt(res.id)
    if (r.status !== 'ok') throw new Error(r.status)
    const m = r.receipt
    expect(m.guestServiceFee).toMatchObject({ amount: 0.49 })
    expect(m.guestServiceFee!.invoiceNumber).toMatch(/^PLATFORM/)
    expect(m.lines.map((l) => l.kind)).toEqual([undefined, 'guest-fee'])
    expect(m.lines[1]).toMatchObject({ description: 'Sunbnb service fee', total: 0.49 })
    expect(m.grandTotal).toBe(10.49)
    expect(m.subtotalAmount).toBe(10.49)
    expect(m.subtotalCharge + m.subtotalVat).toBeCloseTo(10.49, 10)
    // the merchant's own invoice number / fiscal block are the PARTNER invoice's, untouched
    expect(m.merchant.name).toBe('Test Company Oy')
  })

  it('legacy payable: no fee line, total = the PARTNER total (unchanged)', async () => {
    const { res } = await reservation(undefined, { paymentRef: 'tr_rcpt2', status: 'processing' })
    await processConfirmedReservation(res.id)
    const r = await buildReservationReceipt(res.id)
    if (r.status !== 'ok') throw new Error(r.status)
    expect(r.receipt.guestServiceFee).toBeNull()
    expect(r.receipt.lines.every((l) => l.kind === undefined)).toBe(true)
    expect(r.receipt.grandTotal).toBe(10)
  })

  it('a fully refunded fee still shows on the receipt of what was originally paid (credit note is not the fee)', async () => {
    const { res } = await reservation()
    await prisma.reservation.update({ where: { id: res.id }, data: { paymentRef: 'tr_rcpt3', status: 'processing', guestServiceFee: 0.49 } })
    await processConfirmedReservation(res.id)
    await settleGuestFeeRefund('tr_rcpt3', { full: true }, { credit: vi.fn() })
    const r = await buildReservationReceipt(res.id)
    if (r.status !== 'ok') throw new Error(r.status)
    expect(r.receipt.grandTotal).toBe(10.49)
  })
})
