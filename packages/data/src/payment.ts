/**
 * Shared Payment Processing Service
 *
 * Centralizes all payment business logic: service fee resolution, VAT calculation,
 * and idempotent invoice creation for both reservations and orders.
 *
 * Billing model: AGENT / MARKETPLACE
 *   The partner is the merchant of record for the consumer sale; Sunbnb is a
 *   disclosed intermediary that charges the partner a commission. Two invoices
 *   per transaction:
 *   1. PARTNER invoice — product/service lines at the FULL price the consumer
 *      paid (GROSS), taxed at the partner site's VAT rate. The partner's revenue
 *      is the whole consumer payment, not net of commission.
 *   2. PLATFORM (commission) invoice — a B2B invoice FROM Sunbnb TO the partner
 *      for the service fee (recipient = partner). It is NOT a slice of the
 *      consumer's payment. Local VAT applies, or reverse charge for cross-border
 *      EU B2B (0 VAT, partner self-accounts). The commission is collected via
 *      Mollie's applicationFee routing, not added to the consumer total.
 *
 * Key design principles:
 * - Idempotent: safe to call multiple times (webhook + polling convergence)
 * - Transactional: invoices + lines + status update in a single $transaction
 * - Three-tier fee cascade: site → partnerAccount → global settings
 * - Veri*factu ready: sequential invoice numbering and hash chaining per issuer
 */

import { activeLaunchPromotion, isCommissionWaived, type PromotionState } from './promotion'
import { stampPromotionClock } from './promotion-db'
import prisma from '../index'
import { markAttemptPaid } from './payment-attempt'
import { Prisma, ServiceFee, SubscriptionTier } from '@prisma/client'
import { getBusinessEntity, isPlatformIssuable, type BusinessEntity } from './business-entity'
import { guestFeeInvoiceModel, guestTotal } from './guest-fee'
import {
  RESERVATION_COMPLETE,
  RESERVATION_PENDING,
  RESERVATION_PROCESSING,
  RENTAL_COMPLETE,
  RENTAL_PENDING,
  RENTAL_PROCESSING,
  TAB_OPEN,
  TAB_PENDING_PAYMENT,
  ORDER_COMPLETE,
  ORDER_PENDING,
  ORDER_PROCESSING,
  ORDER_CANCELED,
  ORDER_REJECTED,
  ORDER_DISCARDED,
  ORDER_REFUNDED,
  TAB_PAID,
  TAB_SETTLED_CASH,
} from './reservation-status'

// Tab orders live in KITCHEN states while unpaid (complete → accepted → … →
// delivered); paid-ness is tracked on the TAB, not the order status. An order
// belongs to the tab bill unless it was voided. Shared by calculateTabTotal
// and processConfirmedTabPayment so the charged amount always matches the
// invoiced amount.
const TAB_ORDER_VOID_STATUSES = [
  ORDER_CANCELED,
  ORDER_REJECTED,
  ORDER_DISCARDED,
  ORDER_REFUNDED,
]
import { resolveEffectiveFeatures, type SubscriptionFeatureKey } from './subscription'
import { recordInvoiceForTax } from './tax/es-verifactu/record'
import {
  capSourceKey,
  isPlanRateFee,
  rentalCapSourceKey,
  reserveCappedCommission,
  takeCappedCommission,
} from './commission-cap'
import { CAPPED_SERVICE_CODES, PRICING_TIERS } from './pricing-tiers'
import { sistemaInformatico } from './tax/es-verifactu/sistema-informatico'
import {
  allocateInvoiceIdentity,
  ensureSeriesPrefix,
  lockInvoiceSeries,
  PLATFORM_SERIES_KEY,
  PLATFORM_SERIES_PREFIX,
  SERIES_FACTURA,
  SERIES_RECTIFICATIVA,
} from './invoice-series'

// ─── Financial Utilities ────────────────────────────────────────────────────
// Pure math lives in ./payment-math (client-safe, no prisma); re-exported here
// so existing `@repo/data/payment` imports keep working.

import { round, computeVatAndBaseAmounts } from './payment-math'
import { isStripeRef } from './payment-refs'
import { stripePassThrough } from './payment-providers/fee-policy'
export { round, computeVatAndBaseAmounts }

/**
 * Track 036 M1: the provider said paid and the payable is being confirmed, so the attempt that
 * owns this ref is `paid` (it frees the claim). Called BEFORE the idempotency guards so a replay
 * heals an attempt a crash left `open`. Best-effort: the ledger must never block an invoice.
 */
async function markAttemptPaidBestEffort(ref: string | null | undefined): Promise<void> {
  if (!ref) return
  try {
    await markAttemptPaid(ref)
  } catch (err) {
    console.error('[payment] could not mark the payment attempt paid:', err)
  }
}

/**
 * Track 036 G19: the statuses a payable may be in when a paid event confirms it. The status
 * write inside each `processConfirmed*` transaction is a compare-and-set against these, so a
 * concurrent cancel / payment_failed / discard is never overwritten. `pending` is only there
 * for the demo rail (it stamps the ref and confirms in one call).
 */
export const CONFIRMABLE_FROM = {
  reservation: [RESERVATION_PENDING, RESERVATION_PROCESSING],
  order: [ORDER_PENDING, ORDER_PROCESSING],
  rental: [RENTAL_PENDING, RENTAL_PROCESSING],
  tab: [TAB_OPEN, TAB_PENDING_PAYMENT],
} as const

/** Thrown inside a `processConfirmed*` transaction to roll back when the payable left the payment flow. */
class ConfirmLostError extends Error {}

// ─── Service Fee Resolution ─────────────────────────────────────────────────

/**
 * Resolve a service fee using three-tier cascade:
 * 1. Site-specific fee (highest priority)
 * 2. Partner account fee
 * 3. Global settings fee with tier preference (lowest priority / default)
 *    - Prefers tier-specific platform fee, falls back to tier-null default
 */
export function resolveServiceFee(
  siteFees: ServiceFee[],
  accountFees: ServiceFee[],
  settingsFees: ServiceFee[],
  serviceCode: string,
  tier?: SubscriptionTier | null
): ServiceFee | undefined {
  const siteFee = siteFees.find(f => f.serviceCode === serviceCode)
  if (siteFee) return siteFee

  const accountFee = accountFees.find(f => f.serviceCode === serviceCode)
  if (accountFee) return accountFee

  // Platform fees: prefer tier-specific, fall back to tier-null default
  if (tier) {
    const tierFee = settingsFees.find(
      f => f.serviceCode === serviceCode && f.subscriptionTier === tier
    )
    if (tierFee) return tierFee
  }

  return settingsFees.find(
    f => f.serviceCode === serviceCode && f.subscriptionTier === null
  )
}

/**
 * Calculate the actual fee amount from a ServiceFee definition.
 * - Fixed: returns the flat fee amount
 * - Percentage: returns percentage × referenceAmount
 */
export function calculateServiceFeeAmount(
  fee: ServiceFee | undefined,
  referenceAmount: number
): number {
  if (!fee) return 0
  return round(
    fee.chargeType === 'fixed'
      ? (fee.feeAmount ?? 0)
      : ((fee.percentage ?? 0) / 100) * referenceAmount
  )
}

/**
 * THE commission rule — used by every charge-time fee (Mollie applicationFee, Stripe
 * application_fee_amount, Viva isvAmount) AND every PLATFORM invoice, so collected === invoiced.
 * Fixed fee: ONCE per payment, however many sunbeds or rental bookings it covers (the per-sale
 * plan fee, founder decision 2026-11-27; until then a fixed fee was per bed / booking line).
 * Percentage: once on the total paid.
 */
export function serviceFeeForPayment(
  fee: ServiceFee | undefined,
  opts: { total: number }
): number {
  return calculateServiceFeeAmount(fee, opts.total)
}

// ─── Monthly commission cap (CR-002) ────────────────────────────────────────

/**
 * The monthly per-site cap that applies to `fee` for `serviceCode`, or null when uncapped.
 * Only PLAN-RATE fees (platform rows, `isPlanRateFee`) on sunbed / rental codes are capped;
 * negotiated site / account fees win the cascade and are never capped, and F&B is never capped
 * (it is 0% on every plan anyway). The plan row's `monthlyCommissionCapPerSite` is the source;
 * the catalogue value is the fallback for a row that predates the column.
 */
export function monthlyCapFor(
  partnerAccount: { subscription?: { plan?: { tier: SubscriptionTier; monthlyCommissionCapPerSite?: number | null } | null } | null } | null | undefined,
  serviceCode: string,
  fee: ServiceFee | undefined,
): number | null {
  if (!fee || !isPlanRateFee(fee)) return null
  if (!(CAPPED_SERVICE_CODES as readonly string[]).includes(serviceCode)) return null
  const plan = partnerAccount?.subscription?.plan
  if (!plan) return null
  return plan.monthlyCommissionCapPerSite ?? PRICING_TIERS[plan.tier]?.monthlyCommissionCapPerSite ?? null
}

export { rentalCapSourceKey }

/**
 * THE capped commission for a charge (`reserve`, at payment creation) or a PLATFORM invoice
 * (`take`, in `processConfirmed*`). Both go through `@repo/data/commission-cap` with the same
 * `sourceKey`, so the amount decided at charge time is the amount invoiced: Mollie
 * `applicationFee`, Stripe `application_fee_amount` and Viva `isvAmount` all equal the
 * invoice to the cent. Uncapped fees pass straight through without touching the ledger.
 */
export async function cappedCommission(
  phase: 'reserve' | 'take',
  input: {
    siteId: string
    serviceCode: string
    fee: ServiceFee | undefined
    partnerAccount: Parameters<typeof monthlyCapFor>[0]
    uncapped: number
    sourceKey: string
  },
): Promise<number> {
  const cap = monthlyCapFor(input.partnerAccount, input.serviceCode, input.fee)
  if (cap == null) return input.uncapped
  const args = { siteId: input.siteId, sourceKey: input.sourceKey, uncapped: input.uncapped, cap }
  return phase === 'reserve' ? reserveCappedCommission(args) : takeCappedCommission(args)
}

// ─── Credit-note VAT apportionment ──────────────────────────────────────────

export interface CreditVatBucket {
  /** The rate the ORIGINAL sale was taxed at. Carried, never derived. */
  vatRate: number | null
  gross: number
  base: number
  vat: number
}

/**
 * Split a credit amount across the VAT rates the original invoice carried.
 *
 * Why not just divide `totalTax` by `totalCharge`? Because that produces a
 * blended rate, and a blended rate is not a legal `TipoImpositivo`. Production
 * credit notes carry 20.98, 21.01 and 21.03 for exactly this reason; AEAT
 * rejects them. A rectificativa declares the same rates as the document it
 * corrects, so those rates are carried through.
 *
 * Proportional to each rate's share of the original gross, with the rounding
 * remainder assigned to the LARGEST bucket — so the parts always sum back to
 * `amount` to the cent, whatever the split. A credit that did not sum to the
 * refund would show up later as an unexplained balance.
 *
 * Exported for testing; the rounding is the part worth pinning.
 */
export function apportionCreditByVatRate(
  lines: { vatRate: number | null; charge: number; tax: number; amount: number }[],
  amount: number,
): CreditVatBucket[] {
  const byRate = new Map<number | null, number>()
  for (const line of lines) {
    byRate.set(line.vatRate, (byRate.get(line.vatRate) ?? 0) + line.amount)
  }

  const totalGross = Array.from(byRate.values()).reduce((a, b) => a + b, 0)

  // No lines, or a zero-total original: nothing to apportion against. Fall back
  // to one bucket at the single rate present, if there is one.
  if (byRate.size === 0 || totalGross <= 0) {
    const only = byRate.size === 1 ? Array.from(byRate.keys())[0]! : null
    const { baseAmount, vatAmount } = computeVatAndBaseAmounts(amount, only ?? 0)
    return [{ vatRate: only, gross: round(amount), base: baseAmount, vat: vatAmount }]
  }

  const entries = Array.from(byRate.entries()).sort(([, a], [, b]) => b - a)

  // A credit of the WHOLE original is its exact negative twin: carry each rate's stored base / VAT
  // instead of re-deriving them from the summed gross, which can differ by a cent from the
  // original's per-line roundings (a 2-booking rental group: 2 x 8.26 base vs 16.53).
  if (Math.round(amount * 100) === Math.round(totalGross * 100)) {
    const exact = new Map<number | null, { base: number; vat: number }>()
    for (const line of lines) {
      const cur = exact.get(line.vatRate) ?? { base: 0, vat: 0 }
      cur.base += line.charge
      cur.vat += line.tax
      exact.set(line.vatRate, cur)
    }
    return entries
      .map(([rate, gross]) => ({
        vatRate: rate,
        gross: round(gross),
        base: round(exact.get(rate)!.base),
        vat: round(exact.get(rate)!.vat),
      }))
      .filter((b) => b.gross !== 0)
  }

  // Cents, so the remainder arithmetic is exact.
  const targetCents = Math.round(amount * 100)
  const shares = entries.map(([rate, gross]) => ({
    rate,
    exact: (gross / totalGross) * targetCents,
  }))
  const floors = shares.map((s) => Math.floor(s.exact))
  let remainder = targetCents - floors.reduce((a, b) => a + b, 0)

  // Entries are sorted by gross descending, so the remainder lands on the
  // largest bucket first — the one where a cent is least visible.
  const cents = floors.slice()
  for (let i = 0; remainder > 0; i = (i + 1) % cents.length) {
    cents[i] = cents[i]! + 1
    remainder -= 1
  }

  return shares
    .map((share, i) => {
      const gross = round(cents[i]! / 100)
      const { baseAmount, vatAmount } = computeVatAndBaseAmounts(gross, share.rate ?? 0)
      return { vatRate: share.rate, gross, base: baseAmount, vat: vatAmount }
    })
    .filter((b) => b.gross !== 0)
}

// ─── Commission (PLATFORM) invoice helpers ──────────────────────────────────

/**
 * Stripe bills the PLATFORM for card processing (Connect `fees.payer = 'application'`);
 * `STRIPE_APPLICATION_FEE_POLICY` recovers an estimate through the application fee, and the
 * PLATFORM invoice bills it to the partner as a VAT-exempt `processingFee`. Non-Stripe refs
 * (Mollie bills the partner directly, demo, cash) pass nothing through.
 */
export function platformPassThroughFor(
  paymentRef: string | null | undefined,
  grossAmount: number,
): number {
  return isStripeRef(paymentRef) ? stripePassThrough(grossAmount) : 0
}

/** The VAT-exempt processing line on a PLATFORM invoice (PSP fees are never run through reverse-VAT). */
function platformProcessingLine(invoiceId: string, passThrough: number) {
  return {
    charge: passThrough,
    tax: 0,
    amount: passThrough,
    vatRate: 0,
    invoiceId,
    productCode: 'payment-processing',
    description: 'Card payment processing (Stripe)',
  }
}

/**
 * Bill-to fields for the B2B commission invoice — the partner is the recipient.
 * (Agent model: the platform sells an intermediation service to the partner.)
 */
function commissionRecipientFields(partnerAccount: FeeContext['partnerAccount']) {
  return {
    recipientCompanyName: partnerAccount?.company ?? null,
    recipientVatNumber: partnerAccount?.businessId ?? null,
    recipientCompanyAddress: partnerAccount?.address ?? null,
  }
}

/**
 * VAT treatment of the platform commission charged to the partner.
 *
 * Cross-border EU B2B (partner VAT-registered in a different country than the
 * platform) → reverse charge: the issuer charges 0 VAT and the partner
 * self-accounts. Otherwise the platform's local VAT rate applies (reverse-VAT
 * split of the VAT-inclusive fee).
 *
 * Note: this treats "different country" as the reverse-charge trigger; both
 * parties are assumed EU. A non-EU partner (outside-scope) is not yet modelled.
 */
function computeCommissionVat(
  feeAmount: number,
  platformVatRate: number,
  partnerCountry: string | null | undefined,
  partnerVatNumber: string | null | undefined,
  platformCountry: string | null | undefined
): { base: number; vat: number; vatRate: number; reverseCharge: boolean } {
  const reverseCharge =
    !!partnerVatNumber &&
    !!partnerCountry &&
    !!platformCountry &&
    partnerCountry !== platformCountry
  if (reverseCharge) {
    return { base: round(feeAmount), vat: 0, vatRate: 0, reverseCharge: true }
  }
  const { baseAmount, vatAmount } = computeVatAndBaseAmounts(feeAmount, platformVatRate)
  return { base: baseAmount, vat: vatAmount, vatRate: platformVatRate, reverseCharge: false }
}

// ─── PLATFORM invoice emitter (shared by every processConfirmed*) ───────────

type InvoiceTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

interface PlatformInvoicesInput {
  tx: InvoiceTx
  /** Source link(s) spread onto every PLATFORM invoice (reservationId / orderId / paymentRef / tableTabId). */
  link: { reservationId?: string; orderId?: string; paymentRef?: string; tableTabId?: string }
  extra?: { product?: string }
  invoicedAt: Date
  businessEntity: BusinessEntity
  partnerAccount: FeeContext['partnerAccount']
  platformVatRate: number
  feeCountry: string
  /**
   * Legacy (`guestServiceFee` NULL): the commission billed to the venue. Guest-fee payable: the
   * SNAPSHOTTED fee the guest paid (never recomputed), billed to the guest.
   */
  serviceFee: number
  /** True when `guestServiceFee` is non-null (the new model). */
  guestFee: boolean
  /** Stripe processing pass-through, billed to the venue (VAT-exempt) in both models. */
  passThrough: number
  /** Legacy line description (e.g. "Reservation service fee"). */
  legacyDescription: string
}

/**
 * Write the PLATFORM invoice(s) of one confirmed payment, inside the caller's transaction.
 *
 * - Legacy payable (`guestFee` false): ONE B2B invoice to the venue carrying the commission and,
 *   on Stripe, the processing pass-through (byte-identical to the pre-track-035 behaviour).
 * - Guest-fee payable: the fee goes on a B2C invoice to the GUEST (`guestFeeInvoiceModel`, the
 *   single place D1 lives); the pass-through (D5), if any, on its OWN B2B invoice to the venue
 *   carrying only the VAT-exempt `payment-processing` line.
 */
async function issuePlatformInvoices(a: PlatformInvoicesInput): Promise<void> {
  const { tx, businessEntity, partnerAccount } = a
  const accountId = partnerAccount?.userId ?? ''
  const issuerFields = {
    issuerType: 'PLATFORM',
    issuerVatNumber: businessEntity.vatId || null,
    issuerCompanyName: businessEntity.companyName,
    issuerCompanyAddress: businessEntity.companyAddress || null,
  }
  const fileForTax = async (invoiceId: string, invoiceNumber: string | null) => {
    // File it with AEAT, in THIS transaction (after the lines, which the desglose is built from).
    const rec = await recordInvoiceForTax(tx, invoiceId, sistemaInformatico())
    if (rec.status === 'blocked') {
      console.error(`[Verifactu] ${invoiceNumber} cannot be filed: ${rec.reason}`)
    }
  }

  if (!a.guestFee) {
    const { serviceFee, passThrough } = a
    if (!(serviceFee > 0 || passThrough > 0)) return
    const commission = computeCommissionVat(
      serviceFee, a.platformVatRate,
      partnerAccount?.country, partnerAccount?.businessId, a.feeCountry,
    )
    const platformTotal = passThrough > 0 ? round(serviceFee + passThrough) : serviceFee
    const identity = await allocateInvoiceIdentity(tx, {
      seriesKey: PLATFORM_SERIES_KEY,
      seriesCode: SERIES_FACTURA,
      invoicedAt: a.invoicedAt,
      totalAmount: platformTotal,
      issuerVatNumber: businessEntity.vatId || null,
      prefix: PLATFORM_SERIES_PREFIX,
    })
    const invoice = await tx.invoice.create({
      data: {
        accountId,
        ...a.link,
        totalCharge: passThrough > 0 ? round(commission.base + passThrough) : commission.base,
        totalTax: commission.vat,
        totalAmount: platformTotal,
        ...(passThrough > 0 ? { processingFee: passThrough } : {}),
        invoicedAt: a.invoicedAt,
        ...issuerFields,
        ...commissionRecipientFields(partnerAccount),
        reverseCharge: commission.reverseCharge,
        ...identity,
        ...a.extra,
      },
    })
    if (serviceFee > 0) {
      await tx.invoiceLine.create({
        data: {
          charge: commission.base,
          tax: commission.vat,
          amount: serviceFee,
          vatRate: commission.vatRate,
          invoiceId: invoice.id,
          productCode: 'sunbnb-service-fee',
          description: `${a.legacyDescription}${a.feeCountry ? ` (${a.feeCountry})` : ''}`,
        },
      })
    }
    if (passThrough > 0) {
      await tx.invoiceLine.create({ data: platformProcessingLine(invoice.id, passThrough) })
    }
    await fileForTax(invoice.id, invoice.invoiceNumber)
    return
  }

  // ── Guest-fee payable ──
  if (a.serviceFee > 0) {
    const m = guestFeeInvoiceModel(a.serviceFee, a.platformVatRate)
    const identity = await allocateInvoiceIdentity(tx, {
      seriesKey: PLATFORM_SERIES_KEY,
      seriesCode: SERIES_FACTURA,
      invoicedAt: a.invoicedAt,
      totalAmount: m.totalAmount,
      issuerVatNumber: businessEntity.vatId || null,
      prefix: PLATFORM_SERIES_PREFIX,
    })
    const invoice = await tx.invoice.create({
      data: {
        accountId,
        ...a.link,
        totalCharge: m.totalCharge,
        totalTax: m.totalTax,
        totalAmount: m.totalAmount,
        invoicedAt: a.invoicedAt,
        ...issuerFields,
        recipientType: m.recipientType,
        recipientCompanyName: m.recipientCompanyName,
        recipientVatNumber: m.recipientVatNumber,
        recipientCompanyAddress: m.recipientCompanyAddress,
        reverseCharge: m.reverseCharge,
        ...identity,
        ...a.extra,
      },
    })
    await tx.invoiceLine.create({ data: { ...m.line, invoiceId: invoice.id } })
    await fileForTax(invoice.id, invoice.invoiceNumber)
  }

  if (a.passThrough > 0) {
    const commission = computeCommissionVat(
      0, a.platformVatRate,
      partnerAccount?.country, partnerAccount?.businessId, a.feeCountry,
    )
    const identity = await allocateInvoiceIdentity(tx, {
      seriesKey: PLATFORM_SERIES_KEY,
      seriesCode: SERIES_FACTURA,
      invoicedAt: a.invoicedAt,
      totalAmount: a.passThrough,
      issuerVatNumber: businessEntity.vatId || null,
      prefix: PLATFORM_SERIES_PREFIX,
    })
    const invoice = await tx.invoice.create({
      data: {
        accountId,
        ...a.link,
        totalCharge: a.passThrough,
        totalTax: 0,
        totalAmount: a.passThrough,
        processingFee: a.passThrough,
        invoicedAt: a.invoicedAt,
        ...issuerFields,
        ...commissionRecipientFields(partnerAccount),
        reverseCharge: commission.reverseCharge,
        ...identity,
        ...a.extra,
      },
    })
    await tx.invoiceLine.create({ data: platformProcessingLine(invoice.id, a.passThrough) })
    await fileForTax(invoice.id, invoice.invoiceNumber)
  }
}

/**
 * The Stripe processing pass-through for a payable. Legacy: estimated on the venue amount (the
 * amount charged). Guest-fee payable: on the amount actually CHARGED (venue + fee), the same
 * figure the charge point sent as `application_fee_amount`, so collected === invoiced.
 */
function passThroughForPayable(
  paymentRef: string | null | undefined,
  venueAmount: number,
  guestServiceFee: number | null | undefined,
): number {
  return platformPassThroughFor(
    paymentRef,
    guestServiceFee == null ? venueAmount : guestTotal(venueAmount, guestServiceFee),
  )
}

// ─── Invoice Numbering & Hashing ────────────────────────────────────────────
//
// Both moved to `./invoice-series` when numbering became PER ISSUER (track 026).
// What used to live here keyed the series and the chain on the `issuerType`
// string, so every partner in every country shared one sequence and one chain —
// and `computeInvoiceHash` was private, which made the integrity claim
// impossible to verify from outside this file. See that module's header for the
// two concurrency/ordering defects the move also fixes.

/**
 * The fee actually CHARGED for a booking: the resolved fee, or none while the partner's launch
 * promotion covers that booking (track 027 D9). Every charge point — the Mollie applicationFee at
 * payment creation and the PLATFORM invoice at confirmation — must go through this, passing the
 * BOOKING's createdAt, so both sides reach the same answer (`isCommissionWaived`). With no fee
 * the existing `> 0` guards already skip the PLATFORM invoice and the Mollie applicationFee.
 */
export function chargeableServiceFee(
  fee: ServiceFee | undefined,
  partnerAccount: { promotions?: PromotionState[] } | null | undefined,
  bookingCreatedAt: Date
): ServiceFee | undefined {
  if (!fee) return fee
  return isCommissionWaived(activeLaunchPromotion(partnerAccount?.promotions), bookingCreatedAt) ? undefined : fee
}

// ─── Fee Context Loading ────────────────────────────────────────────────────

export interface FeeContext {
  site: NonNullable<Awaited<ReturnType<typeof prisma.site.findUnique>>> & {
    serviceFees: ServiceFee[]
  }
  partnerAccount: (Awaited<ReturnType<typeof prisma.partnerAccount.findUnique>> & {
    serviceFees: ServiceFee[]
    subscription: { plan: { tier: SubscriptionTier; monthlyCommissionCapPerSite?: number | null } } | null
    /** Launch offer etc. (track 027 D9) — read via `chargeableServiceFee`. */
    promotions?: PromotionState[]
  }) | null
  settings: (Awaited<ReturnType<typeof prisma.settings.findFirst>> & {
    serviceFees: ServiceFee[]
  }) | null
}

export interface SiteFeeContext extends FeeContext {
  tier: SubscriptionTier | null
  features: Record<SubscriptionFeatureKey, boolean>
}

export interface PartnerFeeContext {
  partnerAccount: FeeContext['partnerAccount']
  settings: FeeContext['settings']
  tier: SubscriptionTier | null
  features: Record<SubscriptionFeatureKey, boolean>
}

/**
 * Fee context for a dine-in tab (dine-in v2). Site-agnostic: for a linked
 * venue `siteFees` carries the site's fee tier (resolution byte-identical to
 * the site rail); for a standalone restaurant it is empty and the cascade
 * starts at the partner-account tier.
 */
export interface TabFeeContext {
  siteFees: ServiceFee[]
  partnerAccount: FeeContext['partnerAccount']
  settings: FeeContext['settings']
  tier: SubscriptionTier | null
}

const SETTINGS_INCLUDE = {
  serviceFees: {
    where: { siteId: null, accountId: null },
  },
} as const

/**
 * Resolve the Settings row for a country, preferring an exact match and
 * falling back to the first available row if none matches. Returns null only
 * when no Settings exist in the DB at all.
 */
async function findCountryMatchedSettings(country: string | null | undefined) {
  if (country) {
    const match = await prisma.settings.findFirst({
      where: { country },
      include: SETTINGS_INCLUDE,
    })
    if (match) return match
  }
  return prisma.settings.findFirst({ include: SETTINGS_INCLUDE })
}

/**
 * Read-only fee resolution context for a site. Settings are matched by the
 * partner's country; falls back to any Settings row when no country match
 * exists. No bootstrap side effects — use for display and read paths.
 *
 * For payment processing (which must guarantee a fee exists), use
 * `loadFeeContext` — it wraps this and adds bootstrap logic.
 */
export async function getSiteFeeContext(siteId: string): Promise<SiteFeeContext> {
  const site = await prisma.site.findUnique({
    where: { id: siteId },
    include: { serviceFees: true },
  })
  if (!site) throw new Error(`Site not found: ${siteId}`)

  const partnerAccount = await prisma.partnerAccount.findUnique({
    where: { userId: site.userId },
    include: {
      serviceFees: true,
      subscription: { include: { plan: { select: { tier: true, monthlyCommissionCapPerSite: true } } } },
      customSubscription: true,
      promotions: { select: { code: true, startedAt: true, endsAt: true, revokedAt: true } },
    },
  })

  const settings = await findCountryMatchedSettings(partnerAccount?.country)
  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const featureOverrides = (partnerAccount?.customSubscription?.featureOverrides as any) ?? null

  return {
    site: site as FeeContext['site'],
    partnerAccount,
    settings,
    tier,
    features: resolveEffectiveFeatures(tier, featureOverrides),
  }
}

/**
 * Read-only fee resolution context for a partner who has no site yet (e.g. the
 * site-creation wizard). Settings are matched by the partner's country with
 * the same fallback as `getSiteFeeContext`.
 */
export async function getPartnerFeeContext(userId: string): Promise<PartnerFeeContext> {
  const partnerAccount = await prisma.partnerAccount.findUnique({
    where: { userId },
    include: {
      serviceFees: true,
      subscription: { include: { plan: { select: { tier: true, monthlyCommissionCapPerSite: true } } } },
      customSubscription: true,
      promotions: { select: { code: true, startedAt: true, endsAt: true, revokedAt: true } },
    },
  })
  const settings = await findCountryMatchedSettings(partnerAccount?.country)
  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const featureOverrides = (partnerAccount?.customSubscription?.featureOverrides as any) ?? null
  return {
    partnerAccount,
    settings,
    tier,
    features: resolveEffectiveFeatures(tier, featureOverrides),
  }
}

/**
 * Convenience: resolve a list of service codes for a site in one call. Codes
 * with no resolved fee are omitted from the result. Read-only — no bootstrap.
 */
export async function resolveSiteFees(
  siteId: string,
  serviceCodes: string[]
): Promise<ServiceFee[]> {
  const ctx = await getSiteFeeContext(siteId)
  return serviceCodes
    .map((code) =>
      resolveServiceFee(
        ctx.site.serviceFees,
        ctx.partnerAccount?.serviceFees ?? [],
        ctx.settings?.serviceFees ?? [],
        code,
        ctx.tier
      )
    )
    .filter((f): f is ServiceFee => Boolean(f))
}

/**
 * Load the full fee resolution context for a site, bootstrapping default
 * Settings and a default ServiceFee for the requested code if none exist.
 * For display/read paths, prefer `getSiteFeeContext` or `resolveSiteFees`.
 *
 * Bootstrap is idempotent and uses transactions to prevent duplicates from
 * concurrent requests.
 */
export async function loadFeeContext(
  siteId: string,
  serviceCode: string
): Promise<FeeContext> {
  const baseCtx = await getSiteFeeContext(siteId)
  const { site, partnerAccount, tier } = baseCtx

  const settings = await ensureSettingsAndFee(
    serviceCode,
    site.serviceFees,
    partnerAccount?.serviceFees ?? [],
    baseCtx.settings,
    tier
  )

  return { site, partnerAccount, settings }
}

/**
 * Shared bootstrap for the fee-context loaders: guarantee that Settings exist
 * and that the requested service code resolves at some cascade level, creating
 * defaults transactionally when missing. Single-sourced so the site and
 * restaurant loaders can never drift.
 */
async function ensureSettingsAndFee(
  serviceCode: string,
  siteFees: ServiceFee[],
  partnerFees: ServiceFee[],
  initialSettings: FeeContext['settings'],
  tier: SubscriptionTier | null
): Promise<FeeContext['settings']> {
  let settings = initialSettings

  // Bootstrap: create default settings + fee in a transaction to prevent duplicates
  if (!settings) {
    await prisma.$transaction(async (tx) => {
      const existing = await tx.settings.findFirst()
      if (existing) return

      const created = await tx.settings.create({
        data: { country: 'FI', currency: 'EUR', vat: 25.5 },
      })
      await tx.serviceFee.create({
        data: {
          settingsId: created.id,
          serviceCode,
          chargeType: 'fixed',
          feeAmount: 1.0,
        },
      })
    })
    settings = await prisma.settings.findFirst({ include: SETTINGS_INCLUDE })
  }

  // Bootstrap: create default service fee if not found at any level
  if (settings) {
    const existingFee = resolveServiceFee(
      siteFees,
      partnerFees,
      settings.serviceFees,
      serviceCode,
      tier
    )
    if (!existingFee) {
      const settingsId = settings.id
      await prisma.$transaction(async (tx) => {
        const currentSettings = await tx.settings.findUnique({
          where: { id: settingsId },
          include: SETTINGS_INCLUDE,
        })
        if (!currentSettings) return
        const alreadyExists = currentSettings.serviceFees.some(
          (f) => f.serviceCode === serviceCode
        )
        if (alreadyExists) return

        await tx.serviceFee.create({
          data: {
            settingsId: currentSettings.id,
            serviceCode,
            chargeType: 'fixed',
            feeAmount: 1.0,
          },
        })
      })
      settings = await prisma.settings.findUnique({
        where: { id: settingsId },
        include: SETTINGS_INCLUDE,
      })
    }
  }

  return settings
}

/**
 * Fee resolution context for a standalone restaurant (dine-in v2). Resolves
 * the partner directly via `Restaurant.partnerAccountId` (a User.id — the
 * PartnerAccount key), with an EMPTY site tier: the cascade is
 * partnerAccount → settings. Same bootstrap guarantees as `loadFeeContext`.
 */
export async function loadRestaurantFeeContext(
  restaurantId: string,
  serviceCode: string
): Promise<TabFeeContext> {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    select: { id: true, partnerAccountId: true },
  })
  if (!restaurant) throw new Error(`Restaurant not found: ${restaurantId}`)

  const base = await getPartnerFeeContext(restaurant.partnerAccountId)
  const settings = await ensureSettingsAndFee(
    serviceCode,
    [],
    base.partnerAccount?.serviceFees ?? [],
    base.settings,
    base.tier
  )

  return { siteFees: [], partnerAccount: base.partnerAccount, settings, tier: base.tier }
}

/**
 * Fee context for a dine-in tab: linked venues (siteId set) resolve through
 * the site rail (`loadFeeContext` — byte-identical fee resolution, site fee
 * tier included); standalone tabs resolve through the restaurant.
 */
export async function loadTabFeeContext(
  tab: { siteId: string | null; restaurantId: string },
  serviceCode: string
): Promise<TabFeeContext> {
  if (tab.siteId) {
    const { site, partnerAccount, settings } = await loadFeeContext(tab.siteId, serviceCode)
    return {
      siteFees: site.serviceFees,
      partnerAccount,
      settings,
      tier: partnerAccount?.subscription?.plan?.tier ?? null,
    }
  }
  return loadRestaurantFeeContext(tab.restaurantId, serviceCode)
}

// ─── Idempotent Reservation Processing ──────────────────────────────────────

export interface ProcessReservationOpts {
  /**
   * Skip the PLATFORM commission invoice. Use for cash/walk-in receipts where
   * the partner is the sole merchant and no Mollie application fee was routed.
   * When true: only a PARTNER invoice is created; reservation.status is NOT
   * updated (it remains 'paid-in-cash').
   */
  skipCommission?: boolean
  /**
   * Override the invoice date. Defaults to `new Date()`. When set, the invoice
   * number's year segment is derived from this date's year so that a back-dated
   * receipt (e.g. a June sale) is numbered in its sale year, not the current year.
   */
  invoicedAt?: Date
  /**
   * Suppress the customer confirmation email. Use for cash receipts (an accounting
   * artifact, not a customer notification) and ESPECIALLY when backfilling historical
   * sales — otherwise customers get "reservation confirmed" emails for sales that
   * happened weeks/months ago. Defaults to false (the online path emails as before).
   */
  skipEmail?: boolean
}

/**
 * Process a confirmed reservation payment: create invoices atomically.
 *
 * Default (no opts) — SPLIT MERCHANT model, behaviour unchanged:
 *   1. PARTNER invoice — product lines (sunbed rental per item)
 *      Taxed at the partner site's VAT rate.
 *      Merchant of record: partner company.
 *   2. PLATFORM invoice — service fee line
 *      Taxed at the VAT rate from the fee's associated Settings entry.
 *      Merchant of record: Sunbnb business entity.
 *   Status is set to RESERVATION_COMPLETE.
 *
 * With { skipCommission: true } — PARTNER-only receipt for cash/walk-in sales:
 *   1. PARTNER invoice only — same product lines as above.
 *   No PLATFORM invoice is created.
 *   Status is NOT mutated (stays 'paid-in-cash').
 *
 * Safe to call multiple times — skips if already processed.
 */
export async function processConfirmedReservation(
  reservationId: string,
  opts?: ProcessReservationOpts
): Promise<boolean> {
  const skipCommission = opts?.skipCommission ?? false
  const skipEmail = opts?.skipEmail ?? false
  const invoicedAtOverride = opts?.invoicedAt

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { items: true, invoices: true },
  })

  if (!reservation) {
    throw new Error(`Reservation not found: ${reservationId}`)
  }

  // Idempotency guard: already processed. A completed payable means its attempt IS paid (heals
  // an attempt a crash left open). The attempt is marked paid only once the payable really
  // confirmed (never up front: a payable that left the flow must not mark its attempt paid).
  if (reservation.status === RESERVATION_COMPLETE || reservation.invoices.length > 0) {
    if (!skipCommission && reservation.status === RESERVATION_COMPLETE) await markAttemptPaidBestEffort(reservation.paymentRef)
    return false
  }

  const { site, partnerAccount, settings } = await loadFeeContext(
    reservation.siteId,
    'sunbed-rental'
  )

  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      site.serviceFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'sunbed-rental',
      tier
    ),
    partnerAccount,
    reservation.createdAt
  )

  const totalPayment = round(reservation.paymentAmount ?? 0)
  const siteVatRate = site.vat ?? 0

  // Commission via serviceFeeForPayment (fixed once per payment, percentage once on the total)
  // with the same total the charge side uses (createReservationMolliePayment: paymentAmount), so
  // collected === invoiced. Computed regardless of skipCommission.
  const uncappedServiceFee = serviceFeeForPayment(matchedFee, { total: totalPayment })
  // CR-002: the monthly cap was decided at charge time (`cappedCommission('reserve', …)` with the
  // same `reservation:<id>` key); `take` reads it back so the invoice equals what was collected.
  // Card at the venue (Viva terminal `viva_`, Tap to Pay `stripe_pi_`) carries the same per-sale
  // fee since 2026-11-27 (it was 0 under CR-002 M-68): the Viva ISV amount and the Tap to Pay
  // application fee are resolved the same way in `reservation-machine-apply.ts`.
  const totalServiceFee = skipCommission
    ? uncappedServiceFee
    : await cappedCommission('take', {
          siteId: reservation.siteId,
          serviceCode: 'sunbed-rental',
          fee: matchedFee,
          partnerAccount,
          uncapped: uncappedServiceFee,
          sourceKey: capSourceKey('reservation', reservation.id),
        })

  // Agent model: the partner sells the full listed price to the consumer, so
  // the PARTNER (revenue) invoice is booked GROSS. The commission is billed
  // separately to the partner via the PLATFORM invoice (it is NOT a slice of
  // the consumer's payment).
  const partnerAmount = totalPayment

  // Load platform business entity for the PLATFORM invoice (only needed when
  // creating the commission invoice, but load outside the transaction to keep
  // the transaction short and avoid blocking on an external read).
  const businessEntity = skipCommission ? null : await getBusinessEntity()
  // Our OWN commission invoice needs our own legal identity. When the
  // platform entity is unconfigured the PARTNER receipt is still written and
  // only the commission invoice is skipped — that one is B2B bookkeeping
  // between us and the partner and can be back-filled, while the receipt is
  // the consumer's legally required document. Letting OUR missing config
  // destroy THEIR document would be the wrong trade.
  //
  // No log when skipCommission is set: that is a cash sale deliberately
  // issuing a receipt only, not a misconfiguration.
  const platformIssuable = businessEntity !== null && isPlatformIssuable(businessEntity)
  if (businessEntity !== null && !platformIssuable) {
    console.error(
      '[Invoice] Platform business entity unconfigured (no company name or tax id) — ' +
        'skipping the PLATFORM commission invoice. Set it in admin → Platform.',
    )
  }

  // Use the VAT rate & country from the fee's associated settings
  const feeSettings =
    !skipCommission && matchedFee
      ? await prisma.settings.findUnique({
          where: { id: matchedFee.settingsId },
          select: { vat: true, country: true },
        })
      : null
  const platformVatRate = feeSettings?.vat ?? businessEntity?.vatRate ?? 0
  const feeCountry = feeSettings?.country ?? ''

  // `confirmed` is true only for the call that performed the transition, so concurrent
  // webhook / poll / reconcile calls send ONE confirmation email (track 036, G14).
  const confirmed = await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction (race-safe)
    const current = await tx.reservation.findUnique({
      where: { id: reservationId },
      include: { invoices: true },
    })
    if (current?.status === RESERVATION_COMPLETE || (current?.invoices?.length ?? 0) > 0) return false

    // Track 036 G19: compare-and-set the status FIRST (it takes the row lock), so a concurrent
    // cancel / payment_failed cannot be overwritten by this confirmation. 0 rows = the payable
    // left the payment flow: write nothing (no invoices, no email).
    if (!skipCommission) {
      const claimed = await tx.reservation.updateMany({
        where: { id: reservationId, status: { in: [...CONFIRMABLE_FROM.reservation] } },
        // Paid: a card collect's rollback marker (founder 2026-12-17) is spent.
        data: { status: RESERVATION_COMPLETE, collectRollback: Prisma.DbNull },
      })
      if (claimed.count === 0) return false
    }

    const invoicedAt = invoicedAtOverride ?? new Date()
    // Invoice number year comes from invoicedAt so that backfilled receipts
    // are numbered in their sale year, not the current calendar year.

    // ── 1. PARTNER Invoice (product lines) ──

    const { baseAmount: partnerBase, vatAmount: partnerVat } =
      computeVatAndBaseAmounts(partnerAmount, siteVatRate)

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: partnerAmount,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        reservationId,
        totalCharge: partnerBase,
        totalTax: partnerVat,
        totalAmount: partnerAmount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
      },
    })
    // Launch offer (track 027 D9): the first LIVE paid booking starts the partner's 30-day
    // clock. Inside this transaction the invoice-series lock serialises the partner, and the
    // stamp is write-once, so concurrent first bookings can't both start it.
    if (partnerAccount?.userId) await stampPromotionClock(tx, partnerAccount.userId, reservation.paymentRef)


    // Product lines — one per sunbed item, at the full listed price (gross).
    const partnerLines = reservation.items.map((item) => {
      const itemPrice = round(item.price ?? site.price ?? 0)
      const { baseAmount: lineBase, vatAmount: lineVat } =
        computeVatAndBaseAmounts(itemPrice, siteVatRate)

      return {
        charge: lineBase,
        tax: lineVat,
        amount: itemPrice,
        vatRate: siteVatRate,
        invoiceId: partnerInvoice.id,
        productCode: 'sunbed-rental',
        description: `Sunbed ${item.number} (${item.category})`,
      }
    })

    if (partnerLines.length > 0) {
      await tx.invoiceLine.createMany({ data: partnerLines })
    }

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // ── 2. PLATFORM invoice(s) — skipped for cash/walk-in receipts ──

    if (!skipCommission && businessEntity && platformIssuable) {
      await issuePlatformInvoices({
        tx,
        link: { reservationId },
        invoicedAt,
        businessEntity,
        partnerAccount,
        platformVatRate,
        feeCountry,
        serviceFee: reservation.guestServiceFee ?? totalServiceFee,
        guestFee: reservation.guestServiceFee != null,
        passThrough: passThroughForPayable(reservation.paymentRef, totalPayment, reservation.guestServiceFee),
        legacyDescription: 'Reservation service fee',
      })
    }

    // Online payments advanced the status above (CAS). Cash walk-ins stay at 'paid-in-cash' —
    // the receipt is a separate accounting artifact.
    return true
  })

  // Send confirmation email (non-blocking, non-throwing). Suppressed for cash
  // receipts / backfills via skipEmail — see ProcessReservationOpts.skipEmail.
  if (confirmed && !skipCommission) await markAttemptPaidBestEffort(reservation.paymentRef)
  if (!skipEmail && confirmed) {
    try {
      const { sendConfirmationEmail } = await import('./reservation-emails')
      sendConfirmationEmail(reservationId).catch(() => {})
    } catch {
      // best-effort: a confirmation-email failure must not block invoice creation
    }
  }
  return confirmed === true
}

// ─── Cash Credit Note (rectificative receipt) ───────────────────────────────

export interface CashCreditNoteOpts {
  /**
   * Cash amount returned to the guest (positive euros). Defaults to the full
   * remaining creditable amount of the receipt. Always capped at
   * (receipt total − already-credited sum) so a lineage of partial refunds can
   * never over-credit the original document.
   */
  amount?: number
  /** Back-date the credit note (mirrors ProcessReservationOpts.invoicedAt). */
  invoicedAt?: Date
}

export type CashCreditNoteResult =
  | { status: 'created'; invoiceId: string; invoiceNumber: string; amount: number }
  | { status: 'skipped'; reason: 'no-receipt' | 'fully-credited' | 'zero-amount' }

/**
 * Issue a credit note against a reservation's PARTNER cash receipt (track 018
 * P2d — the machine's `creditNoteIssue` effect; closes track 015's deferred
 * "cash refund → credit-note").
 *
 * Model: a credit note is an Invoice with NEGATIVE totals/lines, issuerType
 * 'PARTNER' (it participates in the partner's Veri*factu hash chain), its own
 * number series `PARTNER-CN-YYYY-NNNNN`, and `creditsInvoiceId` pointing at the
 * receipt it rectifies. Invoices are immutable (hash chain) — money returned is
 * recorded forward, never by editing or deleting the receipt (I2: over a
 * lineage, Σ receipts − Σ credit notes ≡ Σ non-voided till entries).
 *
 * Negative amounts mean existing PARTNER revenue aggregations net refunds out
 * automatically. VAT is reverse-computed at the receipt's own effective rate
 * (totalTax/totalCharge), so partial credits stay proportional even if the
 * site's configured VAT has changed since the sale.
 *
 * Idempotent per remaining balance: re-running with the same amount after a
 * full credit is a no-op ('fully-credited'). Race-safe: the transaction takes
 * the issuer's advisory lock before the balance re-check, so a concurrent
 * issuer waits and then sees the committed credit rather than racing it.
 */
export async function issueCashCreditNote(
  reservationId: string,
  opts?: CashCreditNoteOpts,
): Promise<CashCreditNoteResult> {
  // The receipt: the reservation's positive PARTNER invoice (cash receipts and
  // online PARTNER invoices share the shape; credit notes exclude themselves).
  const receipt = await prisma.invoice.findFirst({
    where: {
      reservationId,
      issuerType: 'PARTNER',
      creditsInvoiceId: null,
      totalAmount: { gt: 0 },
    },
    orderBy: { invoicedAt: 'asc' },
    // The lines carry the rates the sale was actually taxed at. A credit note
    // must reuse them rather than derive one — see below.
    include: { invoiceLines: true },
  })
  if (!receipt) return { status: 'skipped', reason: 'no-receipt' }

  return creditPartnerReceipt(receipt, {
    amount: opts?.amount,
    invoicedAt: opts?.invoicedAt ?? new Date(),
    productCode: 'cash-refund-credit',
    label: 'cash refund',
  })
}

type PartnerReceipt = Prisma.InvoiceGetPayload<{ include: { invoiceLines: true } }>

/**
 * The shared credit-note writer behind `issueCashCreditNote` (cash refund of a walk-in receipt)
 * and `issuePartnerCreditNotes` (full refund of an online payment). One transaction: the issuer's
 * series lock first, then the balance check, so a concurrent / replayed call finds the committed
 * credit and is a no-op ('fully-credited').
 */
async function creditPartnerReceipt(
  receipt: PartnerReceipt,
  opts: { amount?: number; invoicedAt: Date; productCode: string; label: string },
): Promise<CashCreditNoteResult> {
  const invoicedAt = opts.invoicedAt
  const result = await prisma.$transaction(async (tx) => {
    // Serialise this issuer BEFORE the balance check. The old comment claimed
    // the number lock below did this, but that lock was taken after the check —
    // what actually stopped two concurrent credit notes was the global
    // invoice_number collision, which per-issuer numbering removes.
    await lockInvoiceSeries(tx, receipt.accountId)

    // Balance check INSIDE the tx, now genuinely race-safe: a concurrent issuer
    // waits here and then sees the credit the first one committed.
    const credited = await tx.invoice.aggregate({
      where: { creditsInvoiceId: receipt.id },
      _sum: { totalAmount: true },
    })
    const alreadyCredited = round(Math.abs(credited._sum.totalAmount ?? 0))
    const creditable = round(receipt.totalAmount - alreadyCredited)
    if (creditable <= 0) return { status: 'skipped' as const, reason: 'fully-credited' as const }

    const requested = opts.amount !== undefined ? round(opts.amount) : creditable
    if (requested <= 0) return { status: 'skipped' as const, reason: 'zero-amount' as const }
    const amount = Math.min(requested, creditable)

    // VAT at the rates the RECEIPT actually carried, apportioned across them.
    //
    // This used to derive one effective rate as `totalTax / totalCharge * 100`,
    // which drifts: production credit notes carry stored rates of 20.98, 21.01
    // and 21.03 instead of 21. A fiscal record must declare a legal rate, and
    // AEAT rejects 20.98 outright — so the rate is carried, never recomputed.
    //
    // A partial credit is split across the receipt's rate buckets in proportion
    // to what each contributed, with the remainder going to the largest bucket
    // so the parts always sum back to `amount` exactly.
    const buckets = apportionCreditByVatRate(receipt.invoiceLines, amount)
    // A whole-document credit mirrors the original's header too (its stored base / VAT), so sale +
    // note net to exactly zero on every aggregate; a partial credit sums its buckets.
    const whole = amount === receipt.totalAmount
    const baseAmount = whole ? receipt.totalCharge : round(buckets.reduce((sum, b) => sum + b.base, 0))
    const vatAmount = whole ? receipt.totalTax : round(buckets.reduce((sum, b) => sum + b.vat, 0))

    const creditNoteIdentityKey = receipt.accountId
    const creditNoteIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: creditNoteIdentityKey,
      seriesCode: SERIES_RECTIFICATIVA,
      invoicedAt,
      totalAmount: -amount,
      issuerVatNumber: receipt.issuerVatNumber,
      prefix: await ensureSeriesPrefix(tx, creditNoteIdentityKey),
    })

    const creditNote = await tx.invoice.create({
      data: {
        accountId: receipt.accountId,
        reservationId: receipt.reservationId,
        orderId: receipt.orderId,
        tableTabId: receipt.tableTabId,
        tableReservationId: receipt.tableReservationId,
        paymentRef: receipt.paymentRef,
        creditsInvoiceId: receipt.id,
        totalCharge: -baseAmount,
        totalTax: -vatAmount,
        totalAmount: -amount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: receipt.issuerVatNumber,
        issuerCompanyName: receipt.issuerCompanyName,
        issuerCompanyAddress: receipt.issuerCompanyAddress,
        product: receipt.product,
        ...creditNoteIdentity,
      },
    })


    // One line per rate. A single line could not express a receipt taxed at two
    // rates without inventing a blended one, which is the defect being fixed.
    for (const bucket of buckets) {
      await tx.invoiceLine.create({
        data: {
          invoiceId: creditNote.id,
          charge: -bucket.base,
          tax: -bucket.vat,
          amount: -bucket.gross,
          vatRate: bucket.vatRate,
          productCode: opts.productCode,
          description: `Credit note for ${receipt.invoiceNumber ?? receipt.id} — ${opts.label}`,
        },
      })
    }

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const creditNoteRecord = await recordInvoiceForTax(tx, creditNote.id, sistemaInformatico())
    if (creditNoteRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${creditNote.invoiceNumber} cannot be filed: ${creditNoteRecord.reason}`,
      )
    }

    return {
      status: 'created' as const,
      invoiceId: creditNote.id,
      invoiceNumber: creditNoteIdentity.invoiceNumber,
      amount,
    }
  })

  return result
}

export type PartnerCreditNotesResult = { notes: Extract<CashCreditNoteResult, { status: 'created' }>[]; skipped: number }

/**
 * FULL refund of an online-paid payable: one credit note against EACH positive PARTNER invoice
 * linked by `link` (exactly one field: `reservationId` | `orderId` | `tableTabId` |
 * `tableReservationId` | `paymentRef` for a rental group). Per-rate VAT is carried from the
 * invoice's own lines (orders / tabs are multi-rate). Idempotent: a replay, a webhook echo or a
 * second refund path finds every invoice fully credited and writes nothing. A payable that was
 * never invoiced (orphan refund, held deposit) has no PARTNER invoice and is a no-op.
 * The legacy B2B commission and the Stripe processing invoices are PLATFORM and untouched.
 */
export async function issuePartnerCreditNotes(
  link: { reservationId?: string; orderId?: string; tableTabId?: string; tableReservationId?: string; paymentRef?: string },
  opts: { invoicedAt?: Date } = {},
): Promise<PartnerCreditNotesResult> {
  const entries = Object.entries(link).filter(([, v]) => v != null)
  if (entries.length !== 1) throw new Error('issuePartnerCreditNotes needs exactly one link field')
  const receipts = await prisma.invoice.findMany({
    where: { ...link, issuerType: 'PARTNER', creditsInvoiceId: null, totalAmount: { gt: 0 } },
    orderBy: { invoicedAt: 'asc' },
    include: { invoiceLines: true },
  })
  const out: PartnerCreditNotesResult = { notes: [], skipped: 0 }
  for (const receipt of receipts) {
    const res = await creditPartnerReceipt(receipt, {
      invoicedAt: opts.invoicedAt ?? new Date(),
      productCode: 'refund-credit',
      label: 'refund',
    })
    if (res.status === 'created') out.notes.push(res)
    else out.skipped++
  }
  return out
}

// ─── Idempotent Rental Booking Processing ───────────────────────────────────

/**
 * Process confirmed payment for a group of rental bookings (shared paymentRef).
 *
 * SPLIT MERCHANT model (same as reservations):
 *   1. PARTNER invoice — one line per booking (equipment rental items)
 *      Taxed at the partner site's rentalVat rate.
 *   2. PLATFORM invoice — service fee line
 *      Taxed at the VAT rate from the fee's associated Settings entry.
 *
 * Fee model: fees are INCLUDED in the item price.
 *
 * Safe to call multiple times — skips if already processed.
 *
 * @param paymentRef - The shared payment reference across all bookings in this payment
 */
export async function processConfirmedRentalBooking(
  paymentRef: string
): Promise<boolean> {
  const bookings = await prisma.rentalBooking.findMany({
    where: { paymentRef },
    include: { rentalItem: true },
  })

  if (bookings.length === 0) {
    throw new Error(`No rental bookings found for paymentRef: ${paymentRef}`)
  }

  // Idempotency guard: if all bookings are already complete, skip (their attempt IS paid —
  // this heals one a crash left open; otherwise it is marked paid only after the confirmation).
  if (bookings.every(b => b.status === RENTAL_COMPLETE)) {
    await markAttemptPaidBestEffort(paymentRef)
    return false
  }

  const siteId = bookings[0]!.siteId
  // Track 035: the guest fee of the whole group sits on the lowest-id booking (NULL = legacy).
  const groupGuestFee =
    [...bookings].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!.guestServiceFee ?? null

  const { site, partnerAccount, settings } = await loadFeeContext(
    siteId,
    'equipment-rental'
  )

  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      site.serviceFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'equipment-rental',
      tier
    ),
    partnerAccount,
    bookings[0]!.createdAt
  )

  const totalPayment = round(
    bookings.reduce((sum, b) => sum + (b.paymentAmount ?? b.totalPrice ?? 0), 0)
  )
  const siteVatRate = site.rentalVat ?? site.vat ?? 0

  // Commission via serviceFeeForPayment (fixed once per checkout, percentage once on the total) —
  // same total as the charge side (createRentalBookingMolliePayment), so collected === invoiced.
  const uncappedServiceFee = serviceFeeForPayment(matchedFee, { total: totalPayment })
  // CR-002: read back the capped amount decided at charge time (same `rental:<lowest id>` key).
  const totalServiceFee = await cappedCommission('take', {
    siteId,
    serviceCode: 'equipment-rental',
    fee: matchedFee,
    partnerAccount,
    uncapped: uncappedServiceFee,
    sourceKey: rentalCapSourceKey(bookings.map((b) => b.id)),
  })

  // Agent model: PARTNER invoice booked GROSS; commission billed separately.
  const partnerAmount = totalPayment

  const businessEntity = await getBusinessEntity()
  // Our OWN commission invoice needs our own legal identity. When the
  // platform entity is unconfigured, the PARTNER receipt is still written
  // and only the commission invoice is skipped: that document is B2B
  // bookkeeping between us and the partner and can be back-filled, while
  // the receipt is the consumer's legally required one. Letting OUR
  // missing config destroy THEIR document would be the wrong trade.
  const platformIssuable = isPlatformIssuable(businessEntity)
  if (!platformIssuable) {
    console.error(
      '[Invoice] Platform business entity unconfigured (no company name or tax id) — ' +
        'skipping the PLATFORM commission invoice. Set it in admin → Platform.',
    )
  }

  const feeSettings = matchedFee
    ? await prisma.settings.findUnique({
        where: { id: matchedFee.settingsId },
        select: { vat: true, country: true },
      })
    : null
  const platformVatRate = feeSettings?.vat ?? businessEntity.vatRate
  const feeCountry = feeSettings?.country ?? ''

  // True only for the call that performed the transition: one confirmation email (G14).
  const confirmed = await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction
    const current = await tx.rentalBooking.findMany({
      where: { paymentRef },
    })
    if (current.every(b => b.status === RENTAL_COMPLETE)) return false

    // Track 036 G19: CAS every booking of the group out of its payment-flow status first; if any
    // booking left the flow (cancelled / failed meanwhile) write nothing (the rollback restores
    // the ones already claimed).
    const claimed = await tx.rentalBooking.updateMany({
      where: { paymentRef, status: { in: [...CONFIRMABLE_FROM.rental] } },
      data: { status: RENTAL_COMPLETE },
    })
    if (claimed.count !== current.filter((b) => b.status !== RENTAL_COMPLETE).length) {
      throw new ConfirmLostError()
    }

    const invoicedAt = new Date()

    // ── 1. PARTNER Invoice (equipment lines) ──

    const { baseAmount: partnerBase, vatAmount: partnerVat } =
      computeVatAndBaseAmounts(partnerAmount, siteVatRate)

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: partnerAmount,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        paymentRef,
        totalCharge: partnerBase,
        totalTax: partnerVat,
        totalAmount: partnerAmount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
      },
    })
    // Launch offer (track 027 D9): the first LIVE paid booking starts the partner's 30-day
    // clock. Inside this transaction the invoice-series lock serialises the partner, and the
    // stamp is write-once, so concurrent first bookings can't both start it.
    if (partnerAccount?.userId) await stampPromotionClock(tx, partnerAccount.userId, paymentRef)


    // One line per booking, at the full price (gross).
    const partnerLines = bookings.map((booking) => {
      const bookingPrice = round(booking.paymentAmount ?? booking.totalPrice ?? 0)
      const { baseAmount: lineBase, vatAmount: lineVat } =
        computeVatAndBaseAmounts(bookingPrice, siteVatRate)

      return {
        charge: lineBase,
        tax: lineVat,
        amount: bookingPrice,
        vatRate: siteVatRate,
        invoiceId: partnerInvoice.id,
        productCode: 'equipment-rental',
        description: `${booking.rentalItem?.name ?? 'Equipment'} × ${booking.quantity}`,
      }
    })

    if (partnerLines.length > 0) {
      await tx.invoiceLine.createMany({ data: partnerLines })
    }

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // ── 2. PLATFORM invoice(s) ──

    if (platformIssuable) {
      await issuePlatformInvoices({
        tx,
        link: { paymentRef },
        invoicedAt,
        businessEntity,
        partnerAccount,
        platformVatRate,
        feeCountry,
        serviceFee: groupGuestFee ?? totalServiceFee,
        guestFee: groupGuestFee != null,
        passThrough: passThroughForPayable(paymentRef, totalPayment, groupGuestFee),
        legacyDescription: 'Equipment rental service fee',
      })
    }

    // (all bookings were advanced to complete by the CAS above)
    return true
  }).catch((err) => {
    if (err instanceof ConfirmLostError) return false
    throw err
  })
  if (!confirmed) return false
  await markAttemptPaidBestEffort(paymentRef)

  // Send confirmation email to the first booking's recipient (non-blocking, non-throwing).
  // The first booking is a representative for the paymentRef group — site, item, and
  // time window are shared for typical single-item rentals. Multi-item groups use the
  // first booking's data (matches the paymentRef's primary booking).
  const firstBookingId = bookings[0]!.id
  try {
    const { sendRentalConfirmationEmail } = await import('./rental-emails')
    sendRentalConfirmationEmail(firstBookingId).catch(() => {})
  } catch {
    // best-effort: a confirmation-email failure must not block invoice creation
  }
  return true
}

// ─── Cash Rental Booking Receipt ────────────────────────────────────────────

export interface ProcessCashRentalOpts {
  /**
   * Override the invoice date. Defaults to `new Date()`. When set, the invoice
   * number's year segment is derived from this date's year so that a back-dated
   * receipt (e.g. a June sale) is numbered in its sale year, not the current year.
   */
  invoicedAt?: Date
}

/**
 * Create a PARTNER-only receipt for a single cash/walk-in rental booking.
 *
 * Design rationale: `processConfirmedRentalBooking` is keyed on `paymentRef`
 * (the Mollie shared payment reference for an online group of bookings). Cash
 * walk-in rentals created via `createWalkInRental` have `paymentRef: null`, so
 * the paymentRef-keyed function cannot serve them. This companion function
 * accepts a single `rentalBookingId` and creates a PARTNER-only invoice for
 * that one booking — no PLATFORM commission (no Mollie routing occurred), no
 * status mutation (the booking stays in its current operational state).
 *
 * VAT: uses `site.rentalVat` with fallback to `site.vat`, matching the VAT
 * rate used by `processConfirmedRentalBooking`.
 *
 * Idempotent: if the booking already has an invoice, returns immediately.
 * Safe to call multiple times (webhook + polling convergence patterns).
 */
export async function processCashRentalBooking(
  rentalBookingId: string,
  opts?: ProcessCashRentalOpts
): Promise<void> {
  const invoicedAtOverride = opts?.invoicedAt

  const booking = await prisma.rentalBooking.findUnique({
    where: { id: rentalBookingId },
    include: { rentalItem: true },
  })

  if (!booking) {
    throw new Error(`RentalBooking not found: ${rentalBookingId}`)
  }

  // The Invoice model has NO rentalBookingId FK — rental invoices link via
  // `paymentRef` (that's how the online grouped path works). Cash walk-in rentals
  // have a null paymentRef, so we derive a deterministic per-booking ref for both
  // linkage and idempotency. (If the booking already has a paymentRef, reuse it.)
  const cashRef = booking.paymentRef ?? `cash-rental-${rentalBookingId}`

  // Idempotency guard: a receipt for this booking already exists.
  const existingInvoices = await prisma.invoice.count({
    where: { paymentRef: cashRef },
  })
  if (existingInvoices > 0) {
    return
  }

  const { site, partnerAccount } = await loadFeeContext(
    booking.siteId,
    'equipment-rental'
  )

  const bookingPrice = round(booking.paymentAmount ?? booking.totalPrice ?? 0)
  const siteVatRate = site.rentalVat ?? site.vat ?? 0

  await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction (race-safe) — by paymentRef.
    const invoiceCount = await tx.invoice.count({ where: { paymentRef: cashRef } })
    if (invoiceCount > 0) return

    const invoicedAt = invoicedAtOverride ?? new Date()
    // Invoice number year comes from invoicedAt so that backfilled receipts
    // are numbered in their sale year, not the current calendar year.

    // ── PARTNER Invoice (single equipment line) ──

    const { baseAmount: partnerBase, vatAmount: partnerVat } =
      computeVatAndBaseAmounts(bookingPrice, siteVatRate)

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: bookingPrice,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        paymentRef: cashRef,
        totalCharge: partnerBase,
        totalTax: partnerVat,
        totalAmount: bookingPrice,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
      },
    })


    // Single line: one booking at the full listed price (gross)
    await tx.invoiceLine.create({
      data: {
        charge: partnerBase,
        tax: partnerVat,
        amount: bookingPrice,
        vatRate: siteVatRate,
        invoiceId: partnerInvoice.id,
        productCode: 'equipment-rental',
        description: `${booking.rentalItem?.name ?? 'Equipment'} × ${booking.quantity}`,
      },
    })

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // Status is NOT mutated — cash walk-in rental stays in its operational state.
  })
}

// ─── Idempotent Order Processing ────────────────────────────────────────────

export interface ProcessOrderOpts {
  /**
   * Skip the PLATFORM commission invoice. Use for cash/walk-in orders where
   * the partner is the sole merchant and no Mollie application fee was routed.
   * When true: only a PARTNER invoice is created; order.status is NOT updated
   * (it remains in its current state, e.g. 'complete' after the counter staff
   * marks it delivered).
   */
  skipCommission?: boolean
  /**
   * Override the invoice date. Defaults to `new Date()`. When set, the invoice
   * number's year segment is derived from this date's year so that a back-dated
   * receipt (e.g. a June sale) is numbered in its sale year, not the current year.
   */
  invoicedAt?: Date
}

/**
 * Process a confirmed order payment: create invoices atomically.
 *
 * Default (no opts) — SPLIT MERCHANT model, behaviour unchanged:
 *   1. PARTNER invoice — product item lines (food & beverage)
 *      Taxed at the partner site's VAT rate.
 *      Merchant of record: partner company.
 *   2. PLATFORM invoice — service fee line
 *      Taxed at the VAT rate from the fee's associated Settings entry.
 *      Merchant of record: Sunbnb business entity.
 *   Status is set to ORDER_COMPLETE.
 *
 * With { skipCommission: true } — PARTNER-only receipt for cash/walk-in sales:
 *   1. PARTNER invoice only — same product lines with per-item VAT.
 *   No PLATFORM invoice is created.
 *   Status is NOT mutated (stays in its current state).
 *
 * Fee model: fees are INCLUDED in the product price.
 * Customer pays exactly order.paymentAmount (the product total).
 * Service fee is deducted and invoiced separately by the platform.
 *
 * Safe to call multiple times — skips if already processed.
 */
export async function processConfirmedOrder(
  orderId: string,
  opts?: ProcessOrderOpts
): Promise<boolean> {
  const skipCommission = opts?.skipCommission ?? false
  const invoicedAtOverride = opts?.invoicedAt

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { orderItems: true, invoices: true },
  })

  if (!order) {
    throw new Error(`Order not found: ${orderId}`)
  }

  // Idempotency guard: already processed (a processed online order means its attempt IS paid;
  // otherwise it is marked paid only after the confirmation below).
  // The status check (ORDER_COMPLETE) is only meaningful for the online path —
  // cash orders may already be at status 'complete' (operators mark them
  // delivered before the receipt is generated), so for the cash path we rely
  // solely on invoice existence.
  if (order.invoices.length > 0 || (!skipCommission && order.status === ORDER_COMPLETE)) {
    if (!skipCommission) await markAttemptPaidBestEffort(order.paymentRef)
    return false
  }

  // Dine-tab orders (restaurant-anchored, siteId possibly null) are invoiced
  // as a group via processConfirmedTabPayment, never individually here.
  if (!order.siteId) {
    throw new Error(`Order ${order.id} has no siteId — not processable on the site order rail`)
  }

  const { site, partnerAccount, settings } = await loadFeeContext(
    order.siteId,
    'food-and-beverage'
  )

  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      site.serviceFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'food-and-beverage',
      tier
    ),
    partnerAccount,
    order.createdAt
  )

  const totalProductAmount = order.paymentAmount ?? 0
  const serviceFeeAmount = calculateServiceFeeAmount(matchedFee, totalProductAmount)

  // Agent model: partner lines are booked GROSS (full per-item price). The
  // commission is billed separately to the partner on the PLATFORM invoice.
  let totalPartnerCharge = 0
  let totalPartnerVat = 0
  let totalPartnerAmount = 0

  const itemCalcs = order.orderItems.map((item) => {
    const itemGross = round(item.totalPrice)
    const { baseAmount: lineBase, vatAmount: lineVat } =
      computeVatAndBaseAmounts(itemGross, item.tax)
    totalPartnerCharge += lineBase
    totalPartnerVat += lineVat
    totalPartnerAmount += itemGross
    return { lineBase, lineVat, itemGross, item }
  })

  totalPartnerCharge = round(totalPartnerCharge)
  totalPartnerVat = round(totalPartnerVat)
  totalPartnerAmount = round(totalPartnerAmount)

  // Load platform business entity for the PLATFORM invoice (only needed when
  // creating the commission invoice, but load outside the transaction to keep
  // the transaction short and avoid blocking on an external read).
  const businessEntity = skipCommission ? null : await getBusinessEntity()
  // Our OWN commission invoice needs our own legal identity. When the
  // platform entity is unconfigured the PARTNER receipt is still written and
  // only the commission invoice is skipped — that one is B2B bookkeeping
  // between us and the partner and can be back-filled, while the receipt is
  // the consumer's legally required document. Letting OUR missing config
  // destroy THEIR document would be the wrong trade.
  //
  // No log when skipCommission is set: that is a cash sale deliberately
  // issuing a receipt only, not a misconfiguration.
  const platformIssuable = businessEntity !== null && isPlatformIssuable(businessEntity)
  if (businessEntity !== null && !platformIssuable) {
    console.error(
      '[Invoice] Platform business entity unconfigured (no company name or tax id) — ' +
        'skipping the PLATFORM commission invoice. Set it in admin → Platform.',
    )
  }

  // Use the VAT rate & country from the fee's associated settings
  const feeSettings =
    !skipCommission && matchedFee
      ? await prisma.settings.findUnique({
          where: { id: matchedFee.settingsId },
          select: { vat: true, country: true },
        })
      : null
  const platformVatRate = feeSettings?.vat ?? businessEntity?.vatRate ?? 0
  const feeCountry = feeSettings?.country ?? ''

  const confirmed = await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction (race-safe).
    // Same logic as the outer guard: cash path checks invoice existence only.
    const current = await tx.order.findUnique({
      where: { id: orderId },
      include: { invoices: true },
    })
    if ((current?.invoices?.length ?? 0) > 0) return false
    if (!skipCommission && current?.status === ORDER_COMPLETE) return false

    // Track 036 G19: CAS the status first (see processConfirmedReservation).
    if (!skipCommission) {
      const claimed = await tx.order.updateMany({
        where: { id: orderId, status: { in: [...CONFIRMABLE_FROM.order] } },
        data: { status: ORDER_COMPLETE },
      })
      if (claimed.count === 0) return false
    }

    const invoicedAt = invoicedAtOverride ?? new Date()
    // Invoice number year comes from invoicedAt so that backfilled receipts
    // are numbered in their sale year, not the current calendar year.

    // ── 1. PARTNER Invoice (product lines) ──

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: totalPartnerAmount,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        orderId,
        totalCharge: totalPartnerCharge,
        totalTax: totalPartnerVat,
        totalAmount: totalPartnerAmount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
      },
    })
    // Launch offer (track 027 D9): the first LIVE paid booking starts the partner's 30-day
    // clock. Inside this transaction the invoice-series lock serialises the partner, and the
    // stamp is write-once, so concurrent first bookings can't both start it.
    if (partnerAccount?.userId) await stampPromotionClock(tx, partnerAccount.userId, order.paymentRef)


    const itemLines = itemCalcs.map(({ lineBase, lineVat, itemGross, item }) => {
      return {
        charge: lineBase,
        tax: lineVat,
        amount: itemGross,
        vatRate: item.tax,
        invoiceId: partnerInvoice.id,
        productCode: 'food-and-beverage',
        description: `${item.name} x (${item.quantity})`,
      }
    })

    if (itemLines.length > 0) {
      await tx.invoiceLine.createMany({ data: itemLines })
    }

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // ── 2. PLATFORM invoice(s) — skipped for cash/walk-in receipts ──

    if (!skipCommission && businessEntity && platformIssuable) {
      await issuePlatformInvoices({
        tx,
        link: { orderId },
        invoicedAt,
        businessEntity,
        partnerAccount,
        platformVatRate,
        feeCountry,
        serviceFee: order.guestServiceFee ?? serviceFeeAmount,
        guestFee: order.guestServiceFee != null,
        passThrough: passThroughForPayable(order.paymentRef, totalPartnerAmount, order.guestServiceFee),
        legacyDescription: 'Order service fee',
      })
    }

    // Online payments advanced the status above (CAS). Cash walk-in orders stay at their
    // current state — the receipt is a separate accounting artifact.
    return true
  })
  if (confirmed && !skipCommission) await markAttemptPaidBestEffort(order.paymentRef)
  return confirmed === true
}

// ─── Idempotent Table-Reservation Deposit Processing ────────────────────────

/**
 * Process a kept no-show deposit: create two invoices atomically.
 *
 * Called when `chargeNoShowDeposit` transitions depositStatus HELD → CHARGED.
 * The deposit amount is already collected; this function records the revenue
 * split for accounting and Veri*factu chain purposes.
 *
 * SPLIT MERCHANT model (mirrors processConfirmedReservation):
 *   1. PARTNER invoice — one line for the kept deposit amount
 *      Taxed at the linked Site's vat rate (same source as sunbed reservations).
 *      Merchant of record: partner company.
 *   2. PLATFORM invoice — service fee line (deducted from partner revenue)
 *      Taxed at the VAT rate from the fee's associated Settings entry.
 *      Merchant of record: Sunbnb business entity.
 *
 * Service code: 'no-show-deposit'. Fee is DEDUCTED from partner revenue
 * (reservation convention) — customer already paid the deposit amount in full.
 *
 * Scope constraint: requires a site-linked restaurant (restaurant.siteId must
 * be non-null). Throws if the restaurant has no site link.
 *
 * Safe to call multiple times — skips if invoices already exist for this
 * tableReservationId.
 */
export async function processChargedTableDeposit(
  tableReservationId: string
): Promise<void> {
  const tableReservation = await prisma.tableReservation.findUnique({
    where: { id: tableReservationId },
    include: { restaurant: true, invoices: true },
  })

  if (!tableReservation) {
    throw new Error(`TableReservation not found: ${tableReservationId}`)
  }

  // Idempotency guard: bail if invoices already exist
  if (tableReservation.invoices.length > 0) {
    return
  }

  if (!tableReservation.depositAmount || tableReservation.depositAmount <= 0) {
    throw new Error(
      `TableReservation ${tableReservationId} has no deposit amount to process`
    )
  }

  const { restaurant } = tableReservation
  if (!restaurant.siteId) {
    throw new Error('Deposit cascade requires a site-linked restaurant')
  }

  const siteId = restaurant.siteId

  const { site, partnerAccount, settings } = await loadFeeContext(
    siteId,
    'no-show-deposit'
  )

  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      site.serviceFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'no-show-deposit',
      tier
    ),
    partnerAccount,
    tableReservation.createdAt
  )

  const totalDeposit = round(tableReservation.depositAmount)
  const siteVatRate = site.vat ?? 0

  const totalServiceFee = calculateServiceFeeAmount(matchedFee, totalDeposit)
  // Agent model: PARTNER invoice booked GROSS (full kept deposit); commission
  // billed separately to the partner on the PLATFORM invoice.
  const partnerAmount = totalDeposit

  const businessEntity = await getBusinessEntity()
  // Our OWN commission invoice needs our own legal identity. When the
  // platform entity is unconfigured, the PARTNER receipt is still written
  // and only the commission invoice is skipped: that document is B2B
  // bookkeeping between us and the partner and can be back-filled, while
  // the receipt is the consumer's legally required one. Letting OUR
  // missing config destroy THEIR document would be the wrong trade.
  const platformIssuable = isPlatformIssuable(businessEntity)
  if (!platformIssuable) {
    console.error(
      '[Invoice] Platform business entity unconfigured (no company name or tax id) — ' +
        'skipping the PLATFORM commission invoice. Set it in admin → Platform.',
    )
  }

  const feeSettings = matchedFee
    ? await prisma.settings.findUnique({
        where: { id: matchedFee.settingsId },
        select: { vat: true, country: true },
      })
    : null
  const platformVatRate = feeSettings?.vat ?? businessEntity.vatRate
  const feeCountry = feeSettings?.country ?? ''

  await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction (race-safe)
    const current = await tx.tableReservation.findUnique({
      where: { id: tableReservationId },
      include: { invoices: true },
    })
    if ((current?.invoices?.length ?? 0) > 0) return

    const invoicedAt = new Date()

    // ── 1. PARTNER Invoice (kept deposit line) ──

    const { baseAmount: partnerBase, vatAmount: partnerVat } =
      computeVatAndBaseAmounts(partnerAmount, siteVatRate)

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: partnerAmount,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        tableReservationId,
        totalCharge: partnerBase,
        totalTax: partnerVat,
        totalAmount: partnerAmount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
        product: 'restaurant',
      },
    })
    // Launch offer (track 027 D9): the first LIVE paid booking starts the partner's 30-day
    // clock. Inside this transaction the invoice-series lock serialises the partner, and the
    // stamp is write-once, so concurrent first bookings can't both start it.
    if (partnerAccount?.userId) await stampPromotionClock(tx, partnerAccount.userId, tableReservation.paymentRef)


    // Single line: the kept no-show deposit
    await tx.invoiceLine.create({
      data: {
        charge: partnerBase,
        tax: partnerVat,
        amount: partnerAmount,
        vatRate: siteVatRate,
        invoiceId: partnerInvoice.id,
        productCode: 'no-show-deposit',
        description: `No-show deposit — ${tableReservation.guestName} (party of ${tableReservation.partySize})`,
      },
    })

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // ── 2. PLATFORM Invoice (service fee) ──

    const passThrough = platformPassThroughFor(tableReservation.paymentRef, totalDeposit)
    if ((totalServiceFee > 0 || passThrough > 0) && platformIssuable) {
      const commission = computeCommissionVat(
        totalServiceFee, platformVatRate,
        partnerAccount?.country, partnerAccount?.businessId, feeCountry
      )

      const platformTotal = passThrough > 0 ? round(totalServiceFee + passThrough) : totalServiceFee

      const platformIdentity = await allocateInvoiceIdentity(tx, {
        seriesKey: PLATFORM_SERIES_KEY,
        seriesCode: SERIES_FACTURA,
        invoicedAt,
        totalAmount: platformTotal,
        issuerVatNumber: businessEntity.vatId || null,
        prefix: PLATFORM_SERIES_PREFIX,
      })

      const platformInvoice = await tx.invoice.create({
        data: {
          accountId: partnerAccount?.userId ?? '',
          tableReservationId,
          totalCharge: passThrough > 0 ? round(commission.base + passThrough) : commission.base,
          totalTax: commission.vat,
          totalAmount: platformTotal,
          ...(passThrough > 0 ? { processingFee: passThrough } : {}),
          invoicedAt,
          issuerType: 'PLATFORM',
          issuerVatNumber: businessEntity.vatId || null,
          issuerCompanyName: businessEntity.companyName,
          issuerCompanyAddress: businessEntity.companyAddress || null,
          ...commissionRecipientFields(partnerAccount),
          reverseCharge: commission.reverseCharge,
          ...platformIdentity,
          product: 'restaurant',
        },
      })


      if (totalServiceFee > 0) {
        await tx.invoiceLine.create({
          data: {
            charge: commission.base,
            tax: commission.vat,
            amount: totalServiceFee,
            vatRate: commission.vatRate,
            invoiceId: platformInvoice.id,
            productCode: 'sunbnb-service-fee',
            description: `No-show deposit service fee${feeCountry ? ` (${feeCountry})` : ''}`,
          },
        })
      }
      if (passThrough > 0) {
        await tx.invoiceLine.create({ data: platformProcessingLine(platformInvoice.id, passThrough) })
      }

      // File it with AEAT, in THIS transaction — an in-scope invoice and its record
      // must not be able to exist separately. This sits AFTER the lines on purpose:
      // the record carries the VAT breakdown, which is built from them, so filing
      // beside the invoice header would block every record for having no desglose.
      // Out-of-scope issuers write nothing; an invoice that cannot be filed still
      // stands, surfaced by the missing-record alert rather than by failing a payment.
      const platformInvoiceRecord = await recordInvoiceForTax(tx, platformInvoice.id, sistemaInformatico())
      if (platformInvoiceRecord.status === 'blocked') {
        console.error(
          `[Verifactu] ${platformInvoice.invoiceNumber} cannot be filed: ${platformInvoiceRecord.reason}`,
        )
      }
    }
  })
}

// ─── Order Service Fee Calculation ──────────────────────────────────────────

/**
 * Calculate the service fee for an order (used for settlement/accounting).
 * Returns the service fee deducted from the merchant's share.
 */
export async function calculateOrderServiceFee(
  orderId: string
): Promise<number> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
  })
  if (!order) throw new Error(`Order not found: ${orderId}`)
  if (!order.siteId) {
    throw new Error(`Order ${order.id} has no siteId — tab orders use calculateTabTotal`)
  }

  const { site, partnerAccount, settings } = await loadFeeContext(
    order.siteId,
    'food-and-beverage'
  )

  const tier = partnerAccount?.subscription?.plan?.tier ?? null
  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      site.serviceFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'food-and-beverage',
      tier
    ),
    partnerAccount,
    order.createdAt
  )

  const amount = order.paymentAmount ?? 0
  return calculateServiceFeeAmount(matchedFee, amount)
}

// ─── Dine-In Tab: Total Calculation ─────────────────────────────────────────

export interface TabTotalResult {
  /** Sum of paymentAmount across all not-yet-paid orders on the tab. */
  ordersTotal: number
  /**
   * The Sunbnb service fee on this tab (0 when waived). Track 035: charged to the GUEST on top of
   * `payableTotal` (see `guestTotal`), snapshotted as `TableTab.guestServiceFee` with the paymentRef.
   * Callers should prefer `guestChargeForTab` (`@repo/data/guest-charge`).
   */
  serviceFee: number
  /** The VENUE amount: exactly the sum of menu prices (= ordersTotal). */
  payableTotal: number
  /** What the provider charges the guest: `payableTotal + serviceFee`. */
  guestTotal: number
  /** IDs of the orders included in this calculation. */
  orderIds: string[]
}

/**
 * Read-only. Sum the tab's unpaid orders to derive the amount the customer
 * must pay, and compute the platform commission in parallel.
 *
 * Fee model (founder-decided 2026-07-25, all F&B): the consumer sees and pays
 * MENU PRICES ONLY — one price, one VAT. The service fee is never added to
 * the customer total; it is deducted from partner revenue via the Mollie
 * applicationFee and billed as the PLATFORM commission invoice, exactly like
 * sunbed reservations and sunbed F&B orders. (v1 dine-in tabs added the fee
 * on top — that model is retired.)
 *
 * "Unpaid orders" = orders on the tab whose status is not yet ORDER_COMPLETE
 * and which have a paymentAmount (i.e. the price has been confirmed by the
 * kitchen flow). In practice for tab ordering, all orders on an open tab are
 * candidates since the tab is paid once at the end.
 */
export async function calculateTabTotal(tabId: string): Promise<TabTotalResult> {
  const tab = await prisma.tableTab.findUnique({
    where: { id: tabId },
    include: {
      orders: {
        where: { status: { notIn: TAB_ORDER_VOID_STATUSES } },
        select: { id: true, paymentAmount: true, totalPrice: true },
      },
    },
  })

  if (!tab) throw new Error(`TableTab not found: ${tabId}`)

  const orders = tab.orders
  const ordersTotal = round(
    orders.reduce((sum, o) => sum + (o.paymentAmount ?? o.totalPrice ?? 0), 0)
  )
  const orderIds = orders.map((o) => o.id)

  const { siteFees, partnerAccount, settings, tier } = await loadTabFeeContext(
    tab,
    'food-and-beverage'
  )

  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      siteFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'food-and-beverage',
      tier
    ),
    partnerAccount,
    tab.createdAt
  )

  const serviceFee = calculateServiceFeeAmount(matchedFee, ordersTotal)
  // Customer pays menu prices only; the fee rides in parallel (applicationFee
  // + PLATFORM invoice), never on top.
  const payableTotal = ordersTotal

  return { ordersTotal, serviceFee, payableTotal, guestTotal: guestTotal(payableTotal, serviceFee), orderIds }
}

// ─── Dine-In Tab: Idempotent Payment Processing ──────────────────────────────

export interface ProcessTabPaymentOpts {
  /**
   * When true, this is a staff cash settlement (track 015 cash-receipt
   * precedent): only a PARTNER invoice is created — no PLATFORM commission
   * invoice. Terminal status becomes TAB_SETTLED_CASH (not TAB_PAID).
   * `tab.paymentRef` may be null; it is NOT required or fabricated for cash.
   *
   * When false/absent (default): full online path — PARTNER + PLATFORM
   * invoices, status = TAB_PAID.
   */
  cash?: boolean
}

/**
 * Process a confirmed tab payment: create invoices atomically across all
 * order rounds of the tab, then mark every order paid and close the tab.
 *
 * Default (no opts / cash: false) — SPLIT MERCHANT model:
 *   1. PARTNER invoice — one InvoiceLine per OrderItem across all rounds,
 *      each line taxed at its own item.tax rate (per-item VAT, like
 *      processConfirmedOrder). Linked via tableTabId.
 *   2. PLATFORM invoice — single service-fee line, B2B commission billed to
 *      the partner. Linked via tableTabId.
 *   Tab closed with status = TAB_PAID.
 *
 * With { cash: true } — PARTNER-only receipt (mirrors processConfirmedReservation
 * skipCommission path, track 015):
 *   1. PARTNER invoice only — same per-item lines as above. No PLATFORM invoice.
 *   `tab.paymentRef` is null / may be absent; no paymentRef written to orders.
 *   Tab closed with status = TAB_SETTLED_CASH.
 *
 * Fee model: `food-and-beverage`. Orders ADD the fee to the customer total
 * (payments.md) — the fee is NOT netted from the PARTNER invoice amount.
 *
 * Idempotency: existing-invoice check on tableTabId AND terminal-status check
 * both before AND inside the transaction. Both TAB_PAID and TAB_SETTLED_CASH
 * are treated as terminal — a cash-settled tab cannot be re-processed by a
 * late webhook (online path), and vice versa.
 *
 * On completion (inside the transaction):
 *   - Each billed order: paymentRef stamped only when present (null for cash).
 *     Kitchen lifecycle states are preserved (payment happens AFTER the kitchen
 *     for tab orders — only pending/processing stragglers are normalized to
 *     ORDER_COMPLETE). Voided orders (canceled/rejected/discarded/refunded) are
 *     neither charged nor invoiced.
 *   - Tab: status = TAB_PAID or TAB_SETTLED_CASH, closedAt = now(),
 *     openTableId = null (MANDATORY — releases the concurrency guard so a new
 *     tab can be opened on the same table).
 *
 * Safe to call multiple times — skips if already processed (idempotent).
 */
export async function processConfirmedTabPayment(
  tabId: string,
  opts?: ProcessTabPaymentOpts,
): Promise<boolean> {
  const skipCommission = opts?.cash ?? false

  const tab = await prisma.tableTab.findUnique({
    where: { id: tabId },
    include: {
      orders: {
        // Same void-exclusion as calculateTabTotal: a discarded/canceled
        // round is neither charged nor invoiced.
        where: { status: { notIn: TAB_ORDER_VOID_STATUSES } },
        include: { orderItems: true },
      },
      invoices: true,
    },
  })

  if (!tab) throw new Error(`TableTab not found: ${tabId}`)

  // Idempotency guard: already processed (both terminal outcomes are final). A PAID tab means its
  // attempt IS paid; otherwise the attempt is marked paid only after the confirmation below.
  if (tab.invoices.length > 0 || tab.status === TAB_PAID || tab.status === TAB_SETTLED_CASH) {
    if (!skipCommission && tab.status === TAB_PAID) await markAttemptPaidBestEffort(tab.paymentRef)
    return false
  }

  const orders = tab.orders

  const { siteFees, partnerAccount, settings, tier } = await loadTabFeeContext(
    tab,
    'food-and-beverage'
  )

  const matchedFee = chargeableServiceFee(
    resolveServiceFee(
      siteFees,
      partnerAccount?.serviceFees ?? [],
      settings?.serviceFees ?? [],
      'food-and-beverage',
      tier
    ),
    partnerAccount,
    tab.createdAt
  )

  // Accumulate per-item lines (per-item VAT like processConfirmedOrder).
  let totalPartnerCharge = 0
  let totalPartnerVat = 0
  let totalPartnerAmount = 0

  const allItemCalcs: Array<{
    lineBase: number
    lineVat: number
    itemGross: number
    item: { name: string; quantity: number; totalPrice: number; tax: number }
  }> = []

  for (const order of orders) {
    for (const item of order.orderItems) {
      const itemGross = round(item.totalPrice)
      const { baseAmount: lineBase, vatAmount: lineVat } =
        computeVatAndBaseAmounts(itemGross, item.tax)
      totalPartnerCharge += lineBase
      totalPartnerVat += lineVat
      totalPartnerAmount += itemGross
      allItemCalcs.push({ lineBase, lineVat, itemGross, item })
    }
  }

  totalPartnerCharge = round(totalPartnerCharge)
  totalPartnerVat = round(totalPartnerVat)
  totalPartnerAmount = round(totalPartnerAmount)

  // Fee is calculated on the gross orders total (payments.md: orders add to
  // customer total — fee on top, not netted from partner amount).
  // For cash settlements no commission invoice is created — skip fee/entity loads.
  const serviceFeeAmount = skipCommission
    ? 0
    : calculateServiceFeeAmount(matchedFee, totalPartnerAmount)

  const businessEntity = skipCommission ? null : await getBusinessEntity()
  // Our OWN commission invoice needs our own legal identity. When the
  // platform entity is unconfigured the PARTNER receipt is still written and
  // only the commission invoice is skipped — that one is B2B bookkeeping
  // between us and the partner and can be back-filled, while the receipt is
  // the consumer's legally required document. Letting OUR missing config
  // destroy THEIR document would be the wrong trade.
  //
  // No log when skipCommission is set: that is a cash sale deliberately
  // issuing a receipt only, not a misconfiguration.
  const platformIssuable = businessEntity !== null && isPlatformIssuable(businessEntity)
  if (businessEntity !== null && !platformIssuable) {
    console.error(
      '[Invoice] Platform business entity unconfigured (no company name or tax id) — ' +
        'skipping the PLATFORM commission invoice. Set it in admin → Platform.',
    )
  }

  const feeSettings =
    !skipCommission && matchedFee
      ? await prisma.settings.findUnique({
          where: { id: matchedFee.settingsId },
          select: { vat: true, country: true },
        })
      : null
  const platformVatRate = feeSettings?.vat ?? businessEntity?.vatRate ?? 0
  const feeCountry = feeSettings?.country ?? ''

  const paymentRef = tab.paymentRef

  const confirmed = await prisma.$transaction(async (tx) => {
    // Serialise this issuer first, so the re-check below actually sees a
    // concurrent caller's work instead of racing it. See lockInvoiceSeries.
    await lockInvoiceSeries(tx, partnerAccount?.userId ?? '')

    // Double-check idempotency inside transaction (race-safe).
    // Both TAB_PAID and TAB_SETTLED_CASH are terminal — a cash-settled tab
    // must not be re-processable by a late online webhook, and vice versa.
    const current = await tx.tableTab.findUnique({
      where: { id: tabId },
      include: { invoices: true },
    })
    if ((current?.invoices?.length ?? 0) > 0) return false
    if (current?.status === TAB_PAID || current?.status === TAB_SETTLED_CASH) return false

    // Track 036 G19: CAS the tab out of its in-flight status first, so a concurrent failure
    // (tab reopened) or discard cannot be overwritten. Cash settles from open OR pending_payment.
    const claimedTab = await tx.tableTab.updateMany({
      where: { id: tabId, status: { in: [...CONFIRMABLE_FROM.tab] } },
      data: { status: skipCommission ? TAB_SETTLED_CASH : TAB_PAID },
    })
    if (claimedTab.count === 0) return false

    const invoicedAt = new Date()

    // ── 1. PARTNER Invoice (all order item lines) ──

    const partnerIdentityKey = partnerAccount?.userId ?? ''
    const partnerIdentity = await allocateInvoiceIdentity(tx, {
      seriesKey: partnerIdentityKey,
      seriesCode: SERIES_FACTURA,
      invoicedAt,
      totalAmount: totalPartnerAmount,
      issuerVatNumber: partnerAccount?.businessId ?? null,
      prefix: await ensureSeriesPrefix(tx, partnerIdentityKey),
    })

    const partnerInvoice = await tx.invoice.create({
      data: {
        accountId: partnerAccount?.userId ?? '',
        tableTabId: tabId,
        paymentRef: paymentRef ?? undefined,
        totalCharge: totalPartnerCharge,
        totalTax: totalPartnerVat,
        totalAmount: totalPartnerAmount,
        invoicedAt,
        issuerType: 'PARTNER',
        issuerVatNumber: partnerAccount?.businessId ?? null,
        issuerCompanyName: partnerAccount?.company ?? null,
        issuerCompanyAddress: partnerAccount?.address ?? null,
        ...partnerIdentity,
        product: 'restaurant',
      },
    })
    // Launch offer (track 027 D9): the first LIVE paid booking starts the partner's 30-day
    // clock. Inside this transaction the invoice-series lock serialises the partner, and the
    // stamp is write-once, so concurrent first bookings can't both start it.
    if (partnerAccount?.userId) await stampPromotionClock(tx, partnerAccount.userId, tab.paymentRef)


    const itemLines = allItemCalcs.map(({ lineBase, lineVat, itemGross, item }) => ({
      charge: lineBase,
      tax: lineVat,
      amount: itemGross,
      vatRate: item.tax,
      invoiceId: partnerInvoice.id,
      productCode: 'food-and-beverage',
      description: `${item.name} x (${item.quantity})`,
    }))

    if (itemLines.length > 0) {
      await tx.invoiceLine.createMany({ data: itemLines })
    }

    // File it with AEAT, in THIS transaction — an in-scope invoice and its record
    // must not be able to exist separately. This sits AFTER the lines on purpose:
    // the record carries the VAT breakdown, which is built from them, so filing
    // beside the invoice header would block every record for having no desglose.
    // Out-of-scope issuers write nothing; an invoice that cannot be filed still
    // stands, surfaced by the missing-record alert rather than by failing a payment.
    const partnerInvoiceRecord = await recordInvoiceForTax(tx, partnerInvoice.id, sistemaInformatico())
    if (partnerInvoiceRecord.status === 'blocked') {
      console.error(
        `[Verifactu] ${partnerInvoice.invoiceNumber} cannot be filed: ${partnerInvoiceRecord.reason}`,
      )
    }

    // ── 2. PLATFORM invoice(s) — skipped for cash settlements ──

    if (!skipCommission && businessEntity && platformIssuable) {
      await issuePlatformInvoices({
        tx,
        link: { tableTabId: tabId, paymentRef: paymentRef ?? undefined },
        extra: { product: 'restaurant' },
        invoicedAt,
        businessEntity,
        partnerAccount,
        platformVatRate,
        feeCountry,
        serviceFee: tab.guestServiceFee ?? serviceFeeAmount,
        guestFee: tab.guestServiceFee != null,
        passThrough: passThroughForPayable(paymentRef, totalPartnerAmount, tab.guestServiceFee),
        legacyDescription: 'Dine-in tab service fee',
      })
    }

    // ── 3. Mark all orders paid and close the tab ──

    const orderIds = orders.map((o) => o.id)

    // Stamp the tab's paymentRef on every billed order (only when present —
    // cash settlements have no paymentRef). Do NOT touch kitchen lifecycle
    // states (accepted/preparing/ready/delivered) — tab orders reach the
    // kitchen BEFORE payment, so overwriting status here would regress a
    // delivered round back to 'complete'. Paid-ness is carried by the tab
    // status (TAB_PAID or TAB_SETTLED_CASH), not by order.status.
    if (paymentRef != null) {
      await tx.order.updateMany({
        where: { id: { in: orderIds } },
        data: { paymentRef },
      })
    }

    // Only normalize stragglers that never entered the kitchen flow.
    await tx.order.updateMany({
      where: { id: { in: orderIds }, status: { in: [ORDER_PENDING, ORDER_PROCESSING] } },
      data: { status: ORDER_COMPLETE },
    })

    // Close the tab: set status, closedAt, and MUST null openTableId to release
    // the one-open-tab-per-table concurrency guard. Status is TAB_PAID for
    // online payments, TAB_SETTLED_CASH for staff cash settlements.
    await tx.tableTab.update({
      where: { id: tabId },
      data: {
        status: skipCommission ? TAB_SETTLED_CASH : TAB_PAID,
        closedAt: invoicedAt,
        openTableId: null,
      },
    })
    return true
  })
  if (confirmed && !skipCommission) await markAttemptPaidBestEffort(tab.paymentRef)
  return confirmed === true
}
