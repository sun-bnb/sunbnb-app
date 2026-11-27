import { vi } from 'vitest'

export const syncStripeSubscription = vi.fn().mockResolvedValue(undefined)
export const handleSubscriptionCanceled = vi.fn().mockResolvedValue(undefined)
export const getPartnerSubscription = vi.fn().mockResolvedValue(null)
export const canCreateSite = vi.fn().mockResolvedValue({ allowed: true, currentCount: 0, maxSites: 999, tier: 'STARTER', overridden: false })
export const resolveEffectiveSubscription = vi.fn().mockImplementation(
  (plan: { tier: string; name: string; monthlyPrice: number; maxSites: number } | null,
   custom: { maxSites: number | null } | null) => ({
    tier: plan?.tier ?? 'STARTER',
    name: plan?.name ?? 'Not subscribed',
    monthlyPrice: plan?.monthlyPrice ?? 0,
    maxSites: custom?.maxSites ?? plan?.maxSites ?? 999,
    isCustom: custom != null && custom.maxSites != null,
    features: { OFF_PLATFORM_BILLING: false },
  })
)
export const getEffectiveSubscriptionForUser = vi.fn().mockResolvedValue({
  tier: 'PRO',
  name: 'Sunbnb',
  monthlyPrice: 29,
  maxSites: 999,
  isCustom: false,
  features: { OFF_PLATFORM_BILLING: true, ONLINE_PAYMENTS: true, FOOD_AND_BEVERAGE: true },
})
export const setPartnerPlan = vi.fn().mockResolvedValue({ status: 'ok', tier: 'PRO', changed: true })
export const planFitIssues = vi.fn().mockReturnValue(null)
export const resolveEffectiveFeatures = vi.fn().mockReturnValue({ OFF_PLATFORM_BILLING: false })

// Constants mirrored from the real module (read by the assistant `inspect` features aspect).
export const SUBSCRIPTION_FEATURES = {
  OFF_PLATFORM_BILLING: {
    key: 'OFF_PLATFORM_BILLING',
    label: 'Off-platform billing',
    description: 'Allow availability-only (unpaid) sites',
  },
  ONLINE_PAYMENTS: {
    key: 'ONLINE_PAYMENTS',
    label: 'Online card payments',
    description: 'Guests can pay sunbed bookings and rentals online by card',
  },
  FOOD_AND_BEVERAGE: {
    key: 'FOOD_AND_BEVERAGE',
    label: 'Food and drink ordering',
    description: 'Menu, orders, tabs and table deposits',
  },
} as const
export const TIER_FEATURE_DEFAULTS = {
  STARTER: { OFF_PLATFORM_BILLING: false, ONLINE_PAYMENTS: false, FOOD_AND_BEVERAGE: false },
  PRO: { OFF_PLATFORM_BILLING: true, ONLINE_PAYMENTS: true, FOOD_AND_BEVERAGE: true },
  BUSINESS: { OFF_PLATFORM_BILLING: true, ONLINE_PAYMENTS: true, FOOD_AND_BEVERAGE: true },
} as const

/** Real logic (pure): a partner who has not subscribed sets up as on the plan. */
export const setupFeatures = vi.fn().mockImplementation(
  (effective: { tier: string; features: Record<string, boolean> }) =>
    effective.tier === 'STARTER' ? { ...TIER_FEATURE_DEFAULTS.PRO } : effective.features,
)
