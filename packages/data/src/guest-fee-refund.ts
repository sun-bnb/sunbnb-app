/**
 * Guest-paid service fee: refund settlement (track 035, P4, founder decision D4).
 *
 * The fee is refunded ONLY on a FULL refund (a full refund returns `guestTotal`; a partial refund
 * returns item amounts only, never any fee). What a full refund of a guest-fee payable means for
 * Sunbnb's books, per provider:
 *
 * - Stripe: the application fee is reversed by the refund (`refund_application_fee: true`).
 * - Viva: Viva reverses the ISV fee itself.
 * - Mollie: application fees are NOT reversible, so the venue's balance pays the guest the fee and
 *   Sunbnb owes the venue that amount. Recorded as a credit on the venue's Stripe Billing customer
 *   balance (`creditCustomerBalance`), idempotent per payment.
 * - Every provider: a credit note (negative PLATFORM invoice, `R` series) against the guest-fee
 *   invoice, so collected - refunded === invoiced - credited.
 *
 * A legacy payable (`guestServiceFee` NULL) is untouched: nothing here applies to it.
 * `settleGuestFeeRefund` never throws: the money has already moved at the provider, so failures
 * are logged and reported in the result for reconciliation.
 */
import prisma from '../index'
import { round } from './payment-math'
import { providerFromRef } from './payment-refs'
import { recordInvoiceForTax } from './tax/es-verifactu/record'
import { sistemaInformatico } from './tax/es-verifactu/sistema-informatico'
import {
  allocateInvoiceIdentity,
  lockInvoiceSeries,
  PLATFORM_SERIES_KEY,
  PLATFORM_SERIES_PREFIX,
  SERIES_RECTIFICATIVA,
} from './invoice-series'
import { apportionCreditByVatRate } from './payment'
import { INVOICE_RECIPIENT_GUEST, GUEST_FEE_PRODUCT_CODE } from './guest-fee'
import { creditCustomerBalance } from './stripe/billing-credit'

export type GuestFeePayableKind = 'reservation' | 'rental' | 'order' | 'tab'

export interface GuestFeePayable {
  kind: GuestFeePayableKind
  /** Reservation / order / tab id, or the rental group's lowest booking id. */
  id: string
  paymentRef: string
  /** The snapshotted fee (> 0 or 0). Never null here: legacy payables are not returned. */
  guestServiceFee: number
  /** `PartnerAccount.userId` that owns the payable. */
  partnerAccountId: string
  /** `Invoice` where-clause fragment that links the payable's invoices. */
  invoiceLink: { reservationId?: string; orderId?: string; tableTabId?: string; paymentRef?: string }
}

/**
 * The guest-fee payable a `paymentRef` belongs to, or null (legacy payable, cash, unknown ref).
 * Also the cheap "should this refund carry guest-fee semantics?" probe for refund callers.
 */
export async function findGuestFeePayable(paymentRef: string): Promise<GuestFeePayable | null> {
  const reservation = await prisma.reservation.findFirst({
    where: { paymentRef },
    select: { id: true, guestServiceFee: true, site: { select: { userId: true } } },
  })
  if (reservation) {
    if (reservation.guestServiceFee == null) return null
    return {
      kind: 'reservation', id: reservation.id, paymentRef,
      guestServiceFee: reservation.guestServiceFee,
      partnerAccountId: reservation.site.userId,
      invoiceLink: { reservationId: reservation.id },
    }
  }
  const bookings = await prisma.rentalBooking.findMany({
    where: { paymentRef },
    select: { id: true, guestServiceFee: true, site: { select: { userId: true } } },
  })
  if (bookings.length) {
    const anchor = [...bookings].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!
    if (anchor.guestServiceFee == null) return null
    return {
      kind: 'rental', id: anchor.id, paymentRef,
      guestServiceFee: anchor.guestServiceFee,
      partnerAccountId: anchor.site.userId,
      invoiceLink: { paymentRef },
    }
  }
  const tab = await prisma.tableTab.findFirst({
    where: { paymentRef },
    select: { id: true, guestServiceFee: true, restaurant: { select: { partnerAccountId: true } } },
  })
  if (tab) {
    if (tab.guestServiceFee == null) return null
    return {
      kind: 'tab', id: tab.id, paymentRef,
      guestServiceFee: tab.guestServiceFee,
      partnerAccountId: tab.restaurant.partnerAccountId,
      invoiceLink: { tableTabId: tab.id },
    }
  }
  const order = await prisma.order.findFirst({
    where: { paymentRef, siteId: { not: null } },
    select: { id: true, guestServiceFee: true, site: { select: { userId: true } } },
  })
  if (order?.site) {
    if (order.guestServiceFee == null) return null
    return {
      kind: 'order', id: order.id, paymentRef,
      guestServiceFee: order.guestServiceFee,
      partnerAccountId: order.site.userId,
      invoiceLink: { orderId: order.id },
    }
  }
  return null
}

export type GuestFeeCreditNoteResult =
  | { status: 'created'; invoiceId: string; invoiceNumber: string; amount: number }
  | { status: 'skipped'; reason: 'no-fee-invoice' | 'fully-credited' }

/**
 * Credit note (negative PLATFORM invoice to the guest, series `R`) for the whole remaining
 * balance of the payable's guest-fee invoice. Idempotent: the second call finds it fully credited.
 * Race-safe: serialised on the PLATFORM series lock before the balance check.
 */
export async function issueGuestFeeCreditNote(
  payable: Pick<GuestFeePayable, 'invoiceLink'>,
  opts: { invoicedAt?: Date } = {},
): Promise<GuestFeeCreditNoteResult> {
  const original = await prisma.invoice.findFirst({
    where: {
      ...payable.invoiceLink,
      issuerType: 'PLATFORM',
      recipientType: INVOICE_RECIPIENT_GUEST,
      creditsInvoiceId: null,
      totalAmount: { gt: 0 },
    },
    orderBy: { invoicedAt: 'asc' },
    include: { invoiceLines: true },
  })
  if (!original) return { status: 'skipped', reason: 'no-fee-invoice' }
  const invoicedAt = opts.invoicedAt ?? new Date()

  return prisma.$transaction(async (tx) => {
    await lockInvoiceSeries(tx, PLATFORM_SERIES_KEY)
    const credited = await tx.invoice.aggregate({
      where: { creditsInvoiceId: original.id },
      _sum: { totalAmount: true },
    })
    const creditable = round(original.totalAmount - Math.abs(credited._sum.totalAmount ?? 0))
    if (creditable <= 0) return { status: 'skipped' as const, reason: 'fully-credited' as const }

    // Same VAT rates as the original (carried, never recomputed).
    const buckets = apportionCreditByVatRate(original.invoiceLines, creditable)
    const base = round(buckets.reduce((sum, b) => sum + b.base, 0))
    const vat = round(buckets.reduce((sum, b) => sum + b.vat, 0))

    const identity = await allocateInvoiceIdentity(tx, {
      seriesKey: PLATFORM_SERIES_KEY,
      seriesCode: SERIES_RECTIFICATIVA,
      invoicedAt,
      totalAmount: -creditable,
      issuerVatNumber: original.issuerVatNumber,
      prefix: PLATFORM_SERIES_PREFIX,
    })
    const note = await tx.invoice.create({
      data: {
        accountId: original.accountId,
        reservationId: original.reservationId,
        orderId: original.orderId,
        tableTabId: original.tableTabId,
        paymentRef: original.paymentRef,
        creditsInvoiceId: original.id,
        totalCharge: -base,
        totalTax: -vat,
        totalAmount: -creditable,
        invoicedAt,
        issuerType: 'PLATFORM',
        issuerVatNumber: original.issuerVatNumber,
        issuerCompanyName: original.issuerCompanyName,
        issuerCompanyAddress: original.issuerCompanyAddress,
        recipientType: INVOICE_RECIPIENT_GUEST,
        reverseCharge: false,
        product: original.product,
        ...identity,
      },
    })
    for (const b of buckets) {
      await tx.invoiceLine.create({
        data: {
          invoiceId: note.id,
          charge: -b.base,
          tax: -b.vat,
          amount: -b.gross,
          vatRate: b.vatRate,
          productCode: GUEST_FEE_PRODUCT_CODE,
          description: `Credit note for ${original.invoiceNumber ?? original.id} - service fee refunded`,
        },
      })
    }
    const rec = await recordInvoiceForTax(tx, note.id, sistemaInformatico())
    if (rec.status === 'blocked') {
      console.error(`[Verifactu] ${note.invoiceNumber} cannot be filed: ${rec.reason}`)
    }
    return { status: 'created' as const, invoiceId: note.id, invoiceNumber: identity.invoiceNumber, amount: creditable }
  })
}

export type VenueCreditResult =
  | { status: 'credited'; balanceTransactionId: string }
  | { status: 'skipped'; reason: 'no-stripe-customer' | 'zero-fee' }
  | { status: 'error'; error: string }

/**
 * Sunbnb owes the venue the fee it can no longer keep (Mollie full refund): credit the venue's
 * Stripe Billing customer balance. No customer (a venue without a subscription customer id) is
 * logged and skipped for manual settlement, never an error.
 */
export async function creditVenueForRefundedGuestFee(
  payable: GuestFeePayable,
  deps: { credit?: typeof creditCustomerBalance } = {},
): Promise<VenueCreditResult> {
  if (!(payable.guestServiceFee > 0)) return { status: 'skipped', reason: 'zero-fee' }
  const sub = await prisma.subscription.findUnique({
    where: { partnerAccountId: payable.partnerAccountId },
    select: { stripeCustomerId: true },
  })
  if (!sub?.stripeCustomerId) {
    console.warn(
      `[guest-fee-refund] venue ${payable.partnerAccountId} has no Stripe customer; ` +
        `EUR ${payable.guestServiceFee} owed for ${payable.kind} ${payable.id} (${payable.paymentRef}) needs manual credit`,
    )
    return { status: 'skipped', reason: 'no-stripe-customer' }
  }
  try {
    const id = await (deps.credit ?? creditCustomerBalance)({
      customerId: sub.stripeCustomerId,
      amount: payable.guestServiceFee,
      idempotencyKey: `guest-fee-refund:${payable.paymentRef}`,
      description: `Guest service fee refunded to guest: ${payable.kind} ${payable.id} (${payable.paymentRef})`,
      metadata: { kind: payable.kind, payableId: payable.id, paymentRef: payable.paymentRef },
    })
    return { status: 'credited', balanceTransactionId: id }
  } catch (err) {
    console.error('[guest-fee-refund] customer balance credit failed', payable.paymentRef, err)
    return { status: 'error', error: err instanceof Error ? err.message : 'credit failed' }
  }
}

export interface GuestFeeRefundSettlement {
  status: 'settled' | 'skipped'
  reason?: 'partial' | 'not-guest-fee-payable'
  creditNote?: GuestFeeCreditNoteResult | { status: 'error'; error: string }
  venueCredit?: VenueCreditResult | { status: 'not-applicable' }
}

/**
 * Call AFTER the provider accepted a refund. `full: false` (a partial refund) is a no-op: the fee
 * is never refunded then (D4). Safe to call twice (credit note and balance credit are idempotent).
 */
export async function settleGuestFeeRefund(
  paymentRef: string | null | undefined,
  opts: { full: boolean },
  deps: { credit?: typeof creditCustomerBalance } = {},
): Promise<GuestFeeRefundSettlement> {
  if (!paymentRef) return { status: 'skipped', reason: 'not-guest-fee-payable' }
  if (!opts.full) return { status: 'skipped', reason: 'partial' }
  let payable: GuestFeePayable | null
  try {
    payable = await findGuestFeePayable(paymentRef)
  } catch (err) {
    console.error('[guest-fee-refund] payable lookup failed', paymentRef, err)
    return { status: 'skipped', reason: 'not-guest-fee-payable' }
  }
  if (!payable) return { status: 'skipped', reason: 'not-guest-fee-payable' }

  let creditNote: GuestFeeRefundSettlement['creditNote']
  try {
    creditNote = await issueGuestFeeCreditNote(payable)
  } catch (err) {
    console.error('[guest-fee-refund] credit note failed', paymentRef, err)
    creditNote = { status: 'error', error: err instanceof Error ? err.message : 'credit note failed' }
  }
  // Only Mollie keeps the fee at the provider; Stripe / Viva reverse it themselves; demo moved no money.
  const venueCredit =
    providerFromRef(paymentRef) === 'mollie'
      ? await creditVenueForRefundedGuestFee(payable, deps)
      : ({ status: 'not-applicable' } as const)
  return { status: 'settled', creditNote, venueCredit }
}
