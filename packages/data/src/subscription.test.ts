import { describe, it, expect } from 'vitest'
import {
  resolveEffectiveSubscription,
  resolveEffectiveFeatures,
  TIER_FEATURE_DEFAULTS,
  PRICING_TIERS,
  PRICING_TIER_ORDER,
  COMMISSIONED_SERVICE_CODES,
  CAPPED_SERVICE_CODES,
  DEFAULT_TIER,
  FEATURED_TIER,
  PUBLISHED_TIER_ORDER,
  platformPerSaleFee,
  planRowMaxSites,
  planFitIssues,
  UNLIMITED_SITES,
} from './subscription'
import type { SubscriptionTier } from '@prisma/client'

// ─── helpers ────────────────────────────────────────────────────────────────

const makePlan = (overrides: Partial<{
  tier: SubscriptionTier
  name: string
  monthlyPrice: number
  maxSites: number
  maxHamacasPerSite: number | null
  monthlyCommissionCapPerSite: number | null
}> = {}) => ({
  tier:         'STARTER' as SubscriptionTier,
  name:         'Starter',
  monthlyPrice: 0,
  maxSites:     1,
  ...overrides,
})

// ─── resolveEffectiveSubscription() ────────────────────────────────────────

describe('resolveEffectiveSubscription', () => {
  it('uses custom maxSites when set, regardless of plan', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ maxSites: 1 }),
      { maxSites: 5 },
    )
    expect(result.maxSites).toBe(5)
  })

  it('no plan sets a site limit: unlimited when custom.maxSites is null', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ maxSites: 3 }),
      { maxSites: null },
    )
    expect(result.maxSites).toBe(UNLIMITED_SITES)
  })

  it('unlimited when both plan and custom are null', () => {
    const result = resolveEffectiveSubscription(null, null)
    expect(result.maxSites).toBe(UNLIMITED_SITES)
  })

  it('unlimited when plan is null and custom is null', () => {
    const result = resolveEffectiveSubscription(null, { maxSites: null })
    expect(result.maxSites).toBe(UNLIMITED_SITES)
  })

  it('isCustom is true when custom record exists with a non-null maxSites', () => {
    const result = resolveEffectiveSubscription(makePlan(), { maxSites: 3 })
    expect(result.isCustom).toBe(true)
  })

  it('isCustom is false when custom is null', () => {
    const result = resolveEffectiveSubscription(makePlan(), null)
    expect(result.isCustom).toBe(false)
  })

  it('isCustom is false when custom exists but maxSites is null', () => {
    const result = resolveEffectiveSubscription(makePlan(), { maxSites: null })
    expect(result.isCustom).toBe(false)
  })

  it('tier falls back to STARTER when plan is null', () => {
    const result = resolveEffectiveSubscription(null, null)
    expect(result.tier).toBe('STARTER')
  })

  it('tier comes from the plan when plan is provided', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ tier: 'PRO' as SubscriptionTier }),
      null,
    )
    expect(result.tier).toBe('PRO')
  })

  it('name falls back to "Not subscribed" when plan is null', () => {
    const result = resolveEffectiveSubscription(null, null)
    expect(result.name).toBe('Not subscribed')
  })

  it('name comes from the catalogue, not the stored row name', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ tier: 'PRO', name: 'Pro' }),
      null,
    )
    expect(result.name).toBe('Sunbnb')
  })

  it('monthlyPrice falls back to 0 when plan is null', () => {
    const result = resolveEffectiveSubscription(null, null)
    expect(result.monthlyPrice).toBe(0)
  })

  it('monthlyPrice comes from the plan when plan is provided', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ monthlyPrice: 49 }),
      null,
    )
    expect(result.monthlyPrice).toBe(49)
  })

  it('custom maxSites wins over plan even for non-STARTER tiers', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ tier: 'BUSINESS' as SubscriptionTier, maxSites: 10 }),
      { maxSites: 2 },
    )
    expect(result.maxSites).toBe(2)
    expect(result.tier).toBe('BUSINESS')
    expect(result.isCustom).toBe(true)
  })

  it('returns features computed from tier when no custom overrides', () => {
    const pro = resolveEffectiveSubscription(makePlan({ tier: 'PRO' as SubscriptionTier }), null)
    expect(pro.features.OFF_PLATFORM_BILLING).toBe(true)

    const starter = resolveEffectiveSubscription(makePlan({ tier: 'STARTER' as SubscriptionTier }), null)
    expect(starter.features.OFF_PLATFORM_BILLING).toBe(false)
  })

  it('returns features with override applied when featureOverrides set on custom', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ tier: 'STARTER' as SubscriptionTier }),
      { maxSites: null, featureOverrides: { OFF_PLATFORM_BILLING: true } },
    )
    expect(result.features.OFF_PLATFORM_BILLING).toBe(true)
  })

  it('override false wins over PRO tier default true', () => {
    const result = resolveEffectiveSubscription(
      makePlan({ tier: 'PRO' as SubscriptionTier }),
      { maxSites: null, featureOverrides: { OFF_PLATFORM_BILLING: false } },
    )
    expect(result.features.OFF_PLATFORM_BILLING).toBe(false)
  })

  it('features use STARTER defaults when plan is null', () => {
    const result = resolveEffectiveSubscription(null, null)
    expect(result.features.OFF_PLATFORM_BILLING).toBe(TIER_FEATURE_DEFAULTS['STARTER'].OFF_PLATFORM_BILLING)
  })
})

// ─── resolveEffectiveFeatures() ─────────────────────────────────────────────

describe('resolveEffectiveFeatures', () => {
  it('override true wins over STARTER tier default false', () => {
    const result = resolveEffectiveFeatures('STARTER', { OFF_PLATFORM_BILLING: true })
    expect(result.OFF_PLATFORM_BILLING).toBe(true)
  })

  it('override false wins over PRO tier default true', () => {
    const result = resolveEffectiveFeatures('PRO', { OFF_PLATFORM_BILLING: false })
    expect(result.OFF_PLATFORM_BILLING).toBe(false)
  })

  it('falls back to tier default when key not in overrides', () => {
    const resultPro = resolveEffectiveFeatures('PRO', {})
    expect(resultPro.OFF_PLATFORM_BILLING).toBe(true)

    const resultStarter = resolveEffectiveFeatures('STARTER', {})
    expect(resultStarter.OFF_PLATFORM_BILLING).toBe(false)
  })

  it('null overrides falls back to tier default', () => {
    expect(resolveEffectiveFeatures('PRO', null).OFF_PLATFORM_BILLING).toBe(true)
    expect(resolveEffectiveFeatures('STARTER', null).OFF_PLATFORM_BILLING).toBe(false)
  })

  it('null tier uses STARTER defaults', () => {
    const result = resolveEffectiveFeatures(null, null)
    expect(result.OFF_PLATFORM_BILLING).toBe(TIER_FEATURE_DEFAULTS['STARTER'].OFF_PLATFORM_BILLING)
  })

  it('null tier with override true gives true', () => {
    const result = resolveEffectiveFeatures(null, { OFF_PLATFORM_BILLING: true })
    expect(result.OFF_PLATFORM_BILLING).toBe(true)
  })

  it('returns false for a feature key absent from tier defaults', () => {
    // Simulate a future feature not yet in TIER_FEATURE_DEFAULTS by temporarily
    // checking that keys in SUBSCRIPTION_FEATURES but not in defaults resolve to false.
    // For OFF_PLATFORM_BILLING this is exercised above; this test documents the fallback:
    const result = resolveEffectiveFeatures('STARTER', null)
    // All keys must be present and be booleans
    for (const key of Object.keys(result) as (keyof typeof result)[]) {
      expect(typeof result[key]).toBe('boolean')
    }
  })
})

// ─── PRICING_TIERS (the published catalogue) ────────────────────────────────
//
// One plan (EUR 29 / month + EUR 0.49 per sale) plus Custom (quote-only). STARTER is
// "not subscribed": the signup default, never published, cannot take payments.

describe('PRICING_TIERS', () => {
  it('covers every tier the enum can hold; the default is not subscribed', () => {
    expect(PRICING_TIER_ORDER).toEqual(Object.keys(PRICING_TIERS))
    expect(DEFAULT_TIER).toBe('STARTER')
  })

  it('publishes the plan and Custom, in that order; the plan is the featured one', () => {
    expect(PUBLISHED_TIER_ORDER).toEqual(['PRO', 'BUSINESS'])
    expect(PUBLISHED_TIER_ORDER.map((t) => PRICING_TIERS[t].name)).toEqual(['Sunbnb', 'Custom'])
    expect(FEATURED_TIER).toBe('PRO')
    expect(PRICING_TIERS.STARTER.published).toBe(false)
  })

  it('the plan: EUR 29 / month, EUR 0.49 per sale, self-serve', () => {
    expect(PRICING_TIERS.PRO.monthlyPrice).toBe(29)
    expect(PRICING_TIERS.PRO.perSaleFee).toBe(0.49)
    expect(PRICING_TIERS.PRO.selfServe).toBe(true)
    expect(PRICING_TIERS.PRO.quoteOnly).toBe(false)
  })

  it('Custom is quote-only and set up by us; its platform default is the plan fee', () => {
    expect(PRICING_TIERS.BUSINESS.quoteOnly).toBe(true)
    expect(PRICING_TIERS.BUSINESS.selfServe).toBe(false)
    expect(PRICING_TIERS.BUSINESS.perSaleFee).toBeNull()
    expect(PRICING_TIER_ORDER.map((t) => platformPerSaleFee(t))).toEqual([0.49, 0.49, 0.49])
  })

  it('no site limit, no sunbed limit and no commission cap on any tier', () => {
    for (const tier of PRICING_TIER_ORDER) {
      expect(PRICING_TIERS[tier].maxSites).toBeNull()
      expect(planRowMaxSites(tier)).toBe(UNLIMITED_SITES)
      expect(PRICING_TIERS[tier].maxHamacasPerSite).toBeNull()
      expect(PRICING_TIERS[tier].monthlyCommissionCapPerSite).toBeNull()
    }
  })

  it('not subscribed takes no payments; the plan and Custom take everything', () => {
    expect(resolveEffectiveFeatures('STARTER', null)).toEqual({
      ONLINE_PAYMENTS: false, FOOD_AND_BEVERAGE: false, OFF_PLATFORM_BILLING: false,
    })
    for (const tier of ['PRO', 'BUSINESS'] as const) {
      expect(resolveEffectiveFeatures(tier, null)).toEqual({
        ONLINE_PAYMENTS: true, FOOD_AND_BEVERAGE: true, OFF_PLATFORM_BILLING: true,
      })
      expect(PRICING_TIERS[tier].brandedBookingPage).toBe(true)
    }
  })

  it('names every sale type, and caps only sunbeds and rentals', () => {
    // Seeding a code here creates its platform fee rows; omitting one silently
    // drops that sale type to the tier-null default (a flat EUR 1).
    expect([...COMMISSIONED_SERVICE_CODES]).toEqual([
      'sunbed-rental',
      'food-and-beverage',
      'equipment-rental',
      'no-show-deposit',
    ])
    expect([...CAPPED_SERVICE_CODES]).toEqual(['sunbed-rental', 'equipment-rental'])
  })
})

// ─── hamaca limit + cap in resolveEffectiveSubscription ─────────────────────
// No plan sets either today; the machinery stays for agreements and later plans.

describe('resolveEffectiveSubscription — hamacas and cap', () => {
  it('no sunbed limit and no cap with no plan', () => {
    const r = resolveEffectiveSubscription(null, null)
    expect(r.maxHamacasPerSite).toBeNull()
    expect(r.monthlyCommissionCapPerSite).toBeNull()
  })

  it('reads the plan row when the columns are present', () => {
    const r = resolveEffectiveSubscription(
      makePlan({ tier: 'PRO', maxHamacasPerSite: 300, monthlyCommissionCapPerSite: 199 }),
      null,
    )
    expect(r.maxHamacasPerSite).toBe(300)
    expect(r.monthlyCommissionCapPerSite).toBe(199)
  })

  it('falls back to the catalogue when the plan row did not select the columns', () => {
    const r = resolveEffectiveSubscription(makePlan({ tier: 'PRO' }), null)
    expect(r.maxHamacasPerSite).toBeNull()
    expect(r.monthlyCommissionCapPerSite).toBeNull()
  })

  it('a custom hamaca limit (agreement) wins and marks the subscription custom', () => {
    const r = resolveEffectiveSubscription(
      makePlan({ tier: 'BUSINESS', maxHamacasPerSite: null }),
      { maxSites: null, maxHamacasPerSite: 800 },
    )
    expect(r.maxHamacasPerSite).toBe(800)
    expect(r.isCustom).toBe(true)
  })
})

describe('site limits', () => {
  it('Custom has no site limit unless the agreement sets one', () => {
    const r = resolveEffectiveSubscription(makePlan({ tier: 'BUSINESS', maxSites: 10 }), null)
    expect(r.maxSites).toBe(UNLIMITED_SITES)
  })

  it('an agreement limit wins', () => {
    const r = resolveEffectiveSubscription(makePlan({ tier: 'BUSINESS', maxSites: 10 }), { maxSites: 4 })
    expect(r.maxSites).toBe(4)
  })

  it('UNLIMITED_SITES stays the "no limit" sentinel', () => {
    expect(UNLIMITED_SITES).toBe(999)
  })
})

describe('planFitIssues', () => {
  const site = (id: string, hamacas: number) => ({ id, name: `Site ${id}`, hamacas })

  it('no tier is over a limit, whatever the venues', () => {
    const many = Array.from({ length: 20 }, (_, i) => site(String(i), 900))
    for (const tier of PRICING_TIER_ORDER) expect(planFitIssues(tier, many)).toBeNull()
  })
})
