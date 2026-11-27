/**
 * Pricing Plan Catalog — one plan plus Custom (2026-11-27).
 *
 *   PRO       "Sunbnb"  EUR 29 / month + EUR 0.49 per sale, every feature, no site limit
 *   BUSINESS  "Custom"  quote-only; terms set per partner in admin (CustomSubscription
 *                       agreement + account-level ServiceFee rows)
 *   STARTER   "Not subscribed" — where a partner lands at signup and after a Stripe
 *                       cancellation. Not a published plan: it can set up sites but
 *                       cannot take payments (every CHARGE_GATES kind is refused).
 *
 * A "sale" is one payment: one reservation checkout (any number of sunbeds), one
 * F&B order, one tab close, one rental checkout, one kept no-show deposit. The fee
 * is the same online and on card at the venue (Viva terminal, Tap to Pay); cash
 * never carries a fee. It is a fixed platform ServiceFee row, charged ONCE per
 * payment by `serviceFeeForPayment`.
 *
 * History: Starter / Pro / Business (6% / 3% / 1.5%) until 2026-11-27; CR-002
 * (2026-11-19) briefly had Gratis / Temporada / Grupo. Kept for later, inert under
 * these values: the per-site sunbed limit (`maxHamacasPerSite`), the monthly
 * commission cap ledger (`monthlyCommissionCapPerSite`), and the tier keys
 * themselves (the enum is unchanged, so no DDL).
 *
 * CLIENT-SAFE: pure data, no prisma import (the type import is erased at
 * compile time). The partner landing page and the in-app plan cards are client
 * components and read this directly, so the marketing copy and the seeded
 * database rows can never drift apart. Keep it that way — `subscription.ts`
 * re-exports everything here for server callers.
 */
import type { SubscriptionTier } from '@prisma/client'

/**
 * Service codes the per-sale fee applies to — every sale that flows through
 * Sunbnb, including a kept no-show table deposit. Codes outside this list fall
 * back to the tier-null platform default in the cascade, so the seed writes an
 * explicit row for each of these on every plan.
 */
export const COMMISSIONED_SERVICE_CODES = [
  'sunbed-rental',
  'food-and-beverage',
  'equipment-rental',
  'no-show-deposit',
] as const

export type CommissionedServiceCode = (typeof COMMISSIONED_SERVICE_CODES)[number]

/** Service codes the monthly per-site commission cap counts (sunbeds + rentals, never F&B). */
export const CAPPED_SERVICE_CODES = ['sunbed-rental', 'equipment-rental'] as const satisfies readonly CommissionedServiceCode[]

export type PricingTierSpec = {
  /** Plan name shown to partners — identical in every language. */
  name: string
  /** Fixed monthly price (EUR, excl. IVA), billed through Stripe; 0 = free, no checkout. */
  monthlyPrice: number
  /** Sites allowed; `null` = no limit (or set per agreement in a CustomSubscription). */
  maxSites: number | null
  /** Hamacas (loungers, one InventoryItem each) per site; `null` = no limit. */
  maxHamacasPerSite: number | null
  /** Platform fee per sale (EUR, fixed, once per payment); `null` = negotiated per partner (Custom). */
  perSaleFee: number | null
  /** Monthly cap (EUR, excl. IVA) on plan-rate sunbed + rental commission per site; `null` = uncapped. */
  monthlyCommissionCapPerSite: number | null
  /** The partner can take payments through Sunbnb (online, QR, card at the venue, cash, pay-on-site). */
  onlinePayments: boolean
  /** Food and drink ordering (menu, orders, tabs, card-paid table deposits). */
  foodAndBeverage: boolean
  /** Off-platform billing: availability-only (unpaid) sites where guests pay on site. */
  offPlatformBilling: boolean
  /** The site's guest booking pages can carry the partner's own brand (brand tab). */
  brandedBookingPage: boolean
  /** Support level shown on the plan card. */
  support: 'community' | 'priority' | 'dedicated'
  /** No public price: the card shows a quote request and there is no checkout. */
  quoteOnly: boolean
  /** A partner may move onto this plan itself (checkout or downgrade); false = only we set it, in admin. */
  selfServe: boolean
  /** Shown as a plan card (landing page, subscription page). STARTER (not subscribed) is not. */
  published: boolean
}

/**
 * The published plans.
 *
 * This is a SEED source, not a runtime shortcut. `prisma/seed-subscriptions.ts`
 * (and the data-move migrations) project it onto `SubscriptionPlan` rows and
 * onto the platform-level `ServiceFee` rows (one per tier × commissioned
 * service code, on every `Settings` row). Fee resolution during a charge still
 * goes through the site → partnerAccount → settings cascade in
 * `resolveServiceFee` — a negotiated site/account fee keeps winning, and an
 * admin can edit the platform rows without a deploy. Stripe product / price
 * ids are per environment and set on the plan rows out of band.
 */
export const PRICING_TIERS = {
  STARTER: {
    name: 'Not subscribed',
    monthlyPrice: 0,
    maxSites: null,
    maxHamacasPerSite: null,
    perSaleFee: 0.49,
    monthlyCommissionCapPerSite: null,
    onlinePayments: false,
    foodAndBeverage: false,
    offPlatformBilling: false,
    brandedBookingPage: false,
    support: 'community',
    quoteOnly: false,
    selfServe: true,
    published: false,
  },
  PRO: {
    name: 'Sunbnb',
    monthlyPrice: 29,
    maxSites: null,
    maxHamacasPerSite: null,
    perSaleFee: 0.49,
    monthlyCommissionCapPerSite: null,
    onlinePayments: true,
    foodAndBeverage: true,
    offPlatformBilling: true,
    brandedBookingPage: true,
    support: 'priority',
    quoteOnly: false,
    selfServe: true,
    published: true,
  },
  BUSINESS: {
    name: 'Custom',
    monthlyPrice: 0,
    maxSites: null,
    maxHamacasPerSite: null,
    perSaleFee: null,
    monthlyCommissionCapPerSite: null,
    onlinePayments: true,
    foodAndBeverage: true,
    offPlatformBilling: true,
    brandedBookingPage: true,
    support: 'dedicated',
    quoteOnly: true,
    selfServe: false,
    published: true,
  },
} as const satisfies Record<SubscriptionTier, PricingTierSpec>

/**
 * "No site limit". `SubscriptionPlan.maxSites` is NOT NULL, so a plan without a
 * limit stores this sentinel; screens show any value at or above it as ∞.
 */
export const UNLIMITED_SITES = 999

/** Every tier, in seed order. Used by the seed and the tests. */
export const PRICING_TIER_ORDER = ['STARTER', 'PRO', 'BUSINESS'] as const satisfies readonly SubscriptionTier[]

/** The plan cards, in display order: the plan, then Custom. */
export const PUBLISHED_TIER_ORDER = PRICING_TIER_ORDER.filter((t) => PRICING_TIERS[t].published)

/**
 * The platform per-sale fee for platform ServiceFee rows. Custom (`perSaleFee`
 * null) seeds the plan fee as its platform default; the negotiated fee lives on
 * account-level rows, which win the cascade.
 */
export const PLAN_PER_SALE_FEE = PRICING_TIERS.PRO.perSaleFee

/** Platform ServiceFee amount seeded for `tier`. */
export function platformPerSaleFee(tier: SubscriptionTier): number {
  return PRICING_TIERS[tier].perSaleFee ?? PLAN_PER_SALE_FEE
}

/** The tier a partner without a subscription is on: not subscribed, cannot take payments. */
export const DEFAULT_TIER: SubscriptionTier = 'STARTER'

/** The self-serve plan (the one Subscribe button). */
export const FEATURED_TIER: SubscriptionTier = 'PRO'

/** `maxSites` as stored on the `SubscriptionPlan` row (the column is NOT NULL). */
export function planRowMaxSites(tier: SubscriptionTier): number {
  return PRICING_TIERS[tier].maxSites ?? UNLIMITED_SITES
}
