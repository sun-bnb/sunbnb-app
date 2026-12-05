/**
 * Guest service fee (track 035) — PURE and client-safe: no prisma, no env, no fetch. Partner
 * price fields (preview + final-price input helper), the user app's price display and the
 * charge path all derive the guest's amounts from these, so they can never disagree.
 *
 * Model: the guest always pays the venue's price + Sunbnb's fee. The venue's price is the only
 * stored price. The fee is the one resolved by the existing cascade (`serviceFeeForPayment`,
 * once per payment), so 0 when it is waived; this module never resolves a fee itself.
 *
 * "Enter the final price" is an INPUT helper only: a venue that wants the guest to pay exactly
 * €10.00 stores €9.51. It is exact for a single-item payment only, because the fee is charged
 * once per payment (two sunbeds at "€10 final" = 2 × €9.51 + €0.49 = €19.51).
 */
import { computeVatAndBaseAmounts, round } from './payment-math'

/** What the guest pays for a payment: the venue's total plus the fee (once per payment). */
export function guestTotal(venueTotal: number, fee: number): number {
  return round(venueTotal + Math.max(0, fee))
}

/**
 * The venue price to store when the venue types the guest's final price. `null` when the final
 * price does not leave a positive venue price (final ≤ fee) or is not a finite number.
 */
export function venuePriceFromFinal(finalPrice: number, fee: number): number | null {
  if (!Number.isFinite(finalPrice) || !Number.isFinite(fee)) return null
  const venue = round(finalPrice - Math.max(0, fee))
  return venue > 0 ? venue : null
}

/** The guest's final price for a single item at `venuePrice` (the price-field preview). */
export function finalPriceFromVenue(venuePrice: number, fee: number): number {
  return guestTotal(venuePrice, fee)
}

/** Invoice line productCode of the guest service fee (also used by the legacy B2B commission line). */
export const GUEST_FEE_PRODUCT_CODE = 'sunbnb-service-fee'

/** `Invoice.recipientType` of the B2C guest-fee invoice; NULL on every other invoice. */
export const INVOICE_RECIPIENT_GUEST = 'GUEST'

export interface GuestFeeInvoiceModel {
  totalCharge: number
  totalTax: number
  totalAmount: number
  reverseCharge: false
  recipientType: typeof INVOICE_RECIPIENT_GUEST
  /** B2C: no bill-to company (a simplified invoice). */
  recipientCompanyName: null
  recipientVatNumber: null
  recipientCompanyAddress: null
  line: { charge: number; tax: number; amount: number; vatRate: number; productCode: string; description: string }
}

/**
 * THE builder of the guest-fee invoice (D1, working assumption): Sunbnb's B2C supply to the guest,
 * VAT-inclusive at the platform rate, never reverse charge, no recipient company. When an adviser
 * settles D1 differently (OSS rate, another series, the venue as collection agent), only this
 * function and its caller's series choice change. PURE.
 */
export function guestFeeInvoiceModel(fee: number, platformVatRate: number): GuestFeeInvoiceModel {
  const amount = round(fee)
  const { baseAmount, vatAmount } = computeVatAndBaseAmounts(amount, platformVatRate)
  return {
    totalCharge: baseAmount,
    totalTax: vatAmount,
    totalAmount: amount,
    reverseCharge: false,
    recipientType: INVOICE_RECIPIENT_GUEST,
    recipientCompanyName: null,
    recipientVatNumber: null,
    recipientCompanyAddress: null,
    line: {
      charge: baseAmount,
      tax: vatAmount,
      amount,
      vatRate: platformVatRate,
      productCode: GUEST_FEE_PRODUCT_CODE,
      description: 'Sunbnb service fee',
    },
  }
}
