/**
 * `money` aspect: how a sale is priced and split for this site -- the resolved per-sale fee per
 * service (site -> partner account -> platform settings cascade, plus the launch-offer waiver), VAT
 * rates, and a worked example. Every number comes from the `@repo/data` helpers the charge and
 * invoice paths use (`resolveServiceFee`, `chargeableServiceFee`, `serviceFeeForPayment`,
 * `computeVatAndBaseAmounts`, Stripe fee policy); nothing is recomputed inline here.
 *
 * Guest-fee model (track 035): the guest pays the venue's price PLUS the Sunbnb service fee; the
 * PARTNER invoice is the venue's price; the fee is never deducted from the venue nor invoiced to it.
 * Payments made before the switch (legacy) had the fee taken from the venue instead.
 */
import {
  chargeableServiceFee,
  computeVatAndBaseAmounts,
  getSiteFeeContext,
  resolveServiceFee,
  round,
  serviceFeeForPayment,
} from '@repo/data/payment'
import { COMMISSIONED_SERVICE_CODES } from '@repo/data/pricing-tiers'
import { stripeApplicationFee, stripePassThrough } from '@repo/data/payment-providers/fee-policy'
import type { InspectProvider } from './types'

/** A beach-day example when the site has no price yet. */
const FALLBACK_PRICE = 20
const EXAMPLE_BEDS = 2

type Fee = { chargeType: string; feeAmount: number | null; percentage: number | null }

const feeText = (f: Fee | undefined): string | null =>
  !f ? null : f.chargeType === 'fixed' ? `${f.feeAmount ?? 0} EUR per sale (once per payment)` : `${f.percentage ?? 0}% of the total`

export const moneyProvider: InspectProvider = {
  name: 'money',
  summary: 'Per-sale fee cascade (site -> account -> platform) resolved for this site, VAT rates, launch-offer waiver and a worked example split computed with the platform helpers.',
  examples: ['What fee do I pay per sale?', 'How much does a guest pay on top of my price?', 'What VAT applies to a sunbed?', 'Is the guest fee waived right now?'],
  async describe(ctx) {
    let fc
    try {
      fc = await getSiteFeeContext(ctx.siteId)
    } catch {
      return { ok: false, error: 'site_not_found' }
    }
    const siteFees = fc.site.serviceFees
    const accountFees = fc.partnerAccount?.serviceFees ?? []
    const settingsFees = fc.settings?.serviceFees ?? []
    const now = new Date()

    const services = COMMISSIONED_SERVICE_CODES.map((code) => {
      const fee = resolveServiceFee(siteFees, accountFees, settingsFees, code, fc.tier)
      const charged = chargeableServiceFee(fee, fc.partnerAccount, now)
      const source = !fee ? 'none' : siteFees.includes(fee) ? 'site override' : accountFees.includes(fee) ? 'account override' : fee.subscriptionTier ? `platform fee for the ${fee.subscriptionTier} plan` : 'platform default'
      return {
        service: code,
        source,
        fee: feeText(fee),
        chargedNow: charged ? feeText(charged) : fee ? 'waived (launch offer)' : null,
      }
    })

    const sunbedFee = resolveServiceFee(siteFees, accountFees, settingsFees, 'sunbed-rental', fc.tier)
    const charged = chargeableServiceFee(sunbedFee, fc.partnerAccount, now)
    const vat = fc.site.vat ?? 0
    const price = fc.site.price && fc.site.price > 0 ? fc.site.price : FALLBACK_PRICE
    const total = round(price * EXAMPLE_BEDS)
    const split = computeVatAndBaseAmounts(total, vat)
    const commission = serviceFeeForPayment(charged, { total })
    const platformVat = fc.settings?.vat ?? 0
    const commissionSplit = computeVatAndBaseAmounts(commission, platformVat)
    const isStripe = fc.site.paymentProvider === 'stripe'
    const processing = isStripe ? stripePassThrough(total) : 0
    const applicationFee = isStripe ? stripeApplicationFee(commission, total) : commission

    return {
      ok: true,
      model: 'The guest pays the venue\'s price PLUS the Sunbnb service fee (venue price 10 EUR -> guest pays 10.49 EUR). The venue keeps its full price: the fee is never deducted from the venue\'s sales and never invoiced to the venue. The fee is charged once per payment and applies to every sale through Sunbnb: online, by QR, and by card at the venue (Viva terminal, Tap to Pay). Cash carries no fee. The fee is refunded to the guest on a full refund. A venue that wants an exact guest total sets its price lower (9.51 EUR -> guest pays 10.00 EUR). For legacy payments made before the switch to guest-paid fees, the fee was taken from the venue instead (PARTNER invoice gross, separate PLATFORM commission invoice). On the Stripe rail, Sunbnb\'s own invoice to the venue carries only the card-processing pass-through. All prices are VAT-inclusive.',
      cascade: 'site override -> partner account override -> platform settings (the plan-specific fee first, then the default). A launch-offer waiver can zero the charged fee.',
      plan: fc.tier ?? 'STARTER',
      services,
      launchOffer: charged || !sunbedFee ? 'not waiving the fee' : 'fee waived by the launch offer for bookings in its window',
      vat: {
        sunbedPercent: fc.site.vat ?? null,
        rentalPercent: fc.site.rentalVat ?? null,
        platformServiceFeePercent: fc.settings?.vat ?? null,
        serviceFee: 'paid by the guest on top of the venue price; not a charge to the venue, so no commission invoice and no reverse charge for the venue',
      },
      provider: fc.site.paymentProvider ?? null,
      example: {
        assumes: `${EXAMPLE_BEDS} beds at ${price} EUR${fc.site.price && fc.site.price > 0 ? ' (this site\'s price)' : ' (placeholder: the site has no price yet)'}, sunbed-rental fee, ${vat}% VAT`,
        guestPays: round(total + commission),
        partnerInvoice: { gross: total, net: split.baseAmount, vat: split.vatAmount },
        guestServiceFee: { gross: commission, net: commissionSplit.baseAmount, vat: commissionSplit.vatAmount, rule: charged?.chargeType === 'fixed' ? 'fixed fee once per payment, however many beds' : 'percentage of the total, once' },
        ...(isStripe ? { cardProcessingPassThrough: processing } : {}),
        takenAsApplicationFee: applicationFee,
        partnerKeeps: round(total - processing),
        note: 'partnerKeeps = the venue price minus the card-processing pass-through on Stripe (zero on Mollie). The guest service fee rides on top of the venue price and is never deducted from the venue. Payment-provider processing fees are VAT-exempt.',
      },
    }
  },
}
