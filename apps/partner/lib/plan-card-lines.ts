import { PRICING_TIERS, PRICING_TIER_ORDER, type PricingTierSpec } from '@repo/data/pricing-tiers'

type T = (key: string, values?: Record<string, string | number>) => string
type Tier = keyof typeof PRICING_TIERS

export type PlanCard = {
  /** The headline term: the monthly price ("€29"), or "On request" on a quote-only plan. */
  headline: string
  /** Under the headline: "/ month", or how a quote-only plan is priced. */
  headlineNote: string
  /** The per-sale fee ("+ €0.49"); null on a quote-only plan. */
  price: string | null
  /** Beside the per-sale fee ("per sale"). */
  priceNote: string | null
  /** The card's lines: what the plan includes, then support. */
  features: string[]
}

const SUPPORT_KEY = {
  community: 'supportCommunity',
  priority: 'supportPriority',
  dedicated: 'supportDedicated',
} as const

/** Euro amount as shown on a card: whole euros bare ("€29"), cents with two decimals ("€0.49"). */
export function euros(amount: number): string {
  return Number.isInteger(amount) ? `€${amount}` : `€${amount.toFixed(2)}`
}

/** The self-serve plan the Custom card refers to ("Everything in Sunbnb"). */
function selfServePlan(): PricingTierSpec | null {
  const tier = PRICING_TIER_ORDER.find((t) => PRICING_TIERS[t].published && PRICING_TIERS[t].selfServe)
  return tier ? PRICING_TIERS[tier] : null
}

/**
 * Plan card content (landing page + in-app subscription view): the €29 plan and the
 * Custom card. `t` is `useTranslations('Landing.plans')`. Every amount comes from
 * PRICING_TIERS, so a card can never promise a price or a fee the app doesn't apply.
 */
export function planCard(tier: Tier, t: T): PlanCard {
  const spec: PricingTierSpec = PRICING_TIERS[tier]
  const features: string[] = []

  if (spec.quoteOnly) {
    const plan = selfServePlan()
    if (plan) features.push(t('everythingIn', { plan: plan.name }))
    features.push(t('customTerms'))
    features.push(t(SUPPORT_KEY[spec.support]))
    return { headline: t('quoteHeadline'), headlineNote: t('quoteNote'), price: null, priceNote: null, features }
  }

  features.push(spec.maxSites === null ? t('unlimited') : t('upToVenues', { count: spec.maxSites }))
  if (spec.maxHamacasPerSite !== null) features.push(t('hamacas', { count: spec.maxHamacasPerSite }))
  if (spec.onlinePayments) features.push(t('payments'))
  if (spec.foodAndBeverage) features.push(t('sales'))
  if (spec.offPlatformBilling) features.push(t('offPlatform'))
  if (spec.brandedBookingPage) features.push(t('branded'))
  features.push(t(SUPPORT_KEY[spec.support]))

  return {
    headline: euros(spec.monthlyPrice),
    headlineNote: t('perMonth'),
    price: spec.perSaleFee !== null ? `+ ${euros(spec.perSaleFee)}` : null,
    priceNote: spec.perSaleFee !== null ? t('perSale') : null,
    features,
  }
}
