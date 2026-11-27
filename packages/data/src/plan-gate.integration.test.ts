import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import type { SubscriptionTier } from '@prisma/client'
import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser, createTestPartnerAccount, createTestSite, createTestInventoryItem,
  createTestRestaurant, createTestSunbedGroup, resetCounter,
} from './test/fixtures'
import { checkChargeAllowed, checkFoodOrderingAllowed, checkHamacaLimit, checkNewSiteHamacas, countHamacas } from './plan-gate'
import { canCreateSite, PRICING_TIERS, planRowMaxSites } from './subscription'

beforeEach(async () => {
  await cleanDatabase()
  resetCounter()
})
afterAll(async () => {
  await disconnectDatabase()
})

/** A partner on `tier` with the catalogue's plan row (limits as seeded). */
async function partnerOn(tier: SubscriptionTier, custom?: { maxSites?: number; maxHamacasPerSite?: number }) {
  const user = await createTestUser()
  await createTestPartnerAccount(user.id)
  const spec = PRICING_TIERS[tier]
  const plan = await prisma.subscriptionPlan.upsert({
    where: { tier },
    update: { maxSites: planRowMaxSites(tier), maxHamacasPerSite: spec.maxHamacasPerSite },
    create: { tier, name: spec.name, monthlyPrice: spec.monthlyPrice, maxSites: planRowMaxSites(tier), maxHamacasPerSite: spec.maxHamacasPerSite },
  })
  await prisma.subscription.create({ data: { partnerAccountId: user.id, planId: plan.id, status: 'ACTIVE' } })
  if (custom) {
    await prisma.customSubscription.create({
      data: { partnerAccountId: user.id, maxSites: custom.maxSites ?? null, maxHamacasPerSite: custom.maxHamacasPerSite ?? null },
    })
  }
  return user.id
}

async function seatSite(userId: string, n: number) {
  const site = await createTestSite(userId)
  await prisma.inventoryItem.createMany({
    data: Array.from({ length: n }, (_, i) => ({
      userId, siteId: site.id, number: i + 1, locationLat: '0', locationLng: '0', status: 'active', category: 'standard',
    })),
  })
  return site.id
}

describe('hamaca limits per site (no plan limits today; an agreement can set one)', () => {
  it('no plan limits sunbeds: a Starter site takes any number', async () => {
    const u = await partnerOn('STARTER')
    const site = await seatSite(u, 400)
    expect(await checkHamacaLimit(site, 100)).toMatchObject({ allowed: true, current: 400, limit: null })
    expect((await checkNewSiteHamacas(u, 1000)).allowed).toBe(true)
  })

  it('an agreement limit of 100: 100 hamacas fit, the 101st is refused', async () => {
    const u = await partnerOn('STARTER', { maxHamacasPerSite: 100 })
    const site = await seatSite(u, 99)
    expect(await checkHamacaLimit(site, 1)).toMatchObject({ allowed: true, current: 99, limit: 100 })
    await createTestInventoryItem(u, site, { number: 100 })
    expect(await checkHamacaLimit(site, 1)).toMatchObject({ allowed: false, current: 100, limit: 100, tier: 'STARTER' })
  })

  it('parasols do not count: a SunbedGroup with two seats is 2 hamacas', async () => {
    const u = await partnerOn('STARTER')
    const site = await seatSite(u, 0)
    const parasol = await createTestSunbedGroup(site)
    await createTestInventoryItem(u, site, { number: 1, sunbedGroupId: parasol.id })
    await createTestInventoryItem(u, site, { number: 2, sunbedGroupId: parasol.id })
    expect(await countHamacas(site)).toBe(2)
  })

  it('agreement limits come from the custom subscription record', async () => {
    const u = await partnerOn('BUSINESS', { maxSites: 12, maxHamacasPerSite: 450 })
    const site = await seatSite(u, 450)
    expect(await checkHamacaLimit(site, 1)).toMatchObject({ allowed: false, limit: 450 })
    expect(await checkNewSiteHamacas(u, 450)).toMatchObject({ allowed: true, limit: 450 })
    expect(await canCreateSite(u)).toMatchObject({ maxSites: 12, overridden: true })
  })

  it('an over-limit venue keeps its sunbeds and only cannot add more', async () => {
    const u = await partnerOn('STARTER', { maxHamacasPerSite: 100 })
    const site = await seatSite(u, 150)
    expect(await checkHamacaLimit(site, 0)).toMatchObject({ allowed: true, current: 150 })
    expect(await checkHamacaLimit(site, 1)).toMatchObject({ allowed: false })
    expect(await countHamacas(site)).toBe(150)
  })
})

describe('site limits', () => {
  it('no tier limits sites; an agreement can', async () => {
    for (const tier of ['STARTER', 'PRO', 'BUSINESS'] as const) {
      const u = await partnerOn(tier)
      for (let i = 0; i < 4; i++) await createTestSite(u)
      expect(await canCreateSite(u)).toMatchObject({ allowed: true })
    }
    const c = await partnerOn('BUSINESS', { maxSites: 2 })
    for (let i = 0; i < 2; i++) await createTestSite(c)
    expect(await canCreateSite(c)).toMatchObject({ allowed: false, currentCount: 2, maxSites: 2 })
  })
})

describe('server-side charge gating', () => {
  const ALL_KINDS = ['reservation', 'rental', 'order', 'card-present', 'cash', 'pay-on-site', 'go-live'] as const

  it('the plan and Custom allow every charge kind, on sites and restaurants', async () => {
    for (const tier of ['PRO', 'BUSINESS'] as const) {
      const u = await partnerOn(tier)
      const site = await seatSite(u, 1)
      const r = await createTestRestaurant(u)
      for (const kind of ALL_KINDS) {
        expect((await checkChargeAllowed(kind, { siteId: site })).allowed).toBe(true)
      }
      expect((await checkFoodOrderingAllowed({ siteId: site })).allowed).toBe(true)
      expect((await checkChargeAllowed('tab', { restaurantId: r.id })).allowed).toBe(true)
      expect((await checkChargeAllowed('table-deposit', { restaurantId: r.id })).allowed).toBe(true)
    }
  })

  it('not subscribed (STARTER, or no subscription row) takes no payment of any kind', async () => {
    const starter = await partnerOn('STARTER')
    const none = await createTestUser()
    await createTestPartnerAccount(none.id)
    for (const u of [starter, none.id]) {
      const site = await seatSite(u, 1)
      const r = await createTestRestaurant(u)
      for (const kind of ALL_KINDS) {
        expect(await checkChargeAllowed(kind, { siteId: site })).toMatchObject({ allowed: false, feature: 'ONLINE_PAYMENTS' })
      }
      expect((await checkFoodOrderingAllowed({ siteId: site })).allowed).toBe(false)
      expect((await checkChargeAllowed('tab', { restaurantId: r.id })).allowed).toBe(false)
    }
  })

  it('an admin feature override wins over the tier', async () => {
    const on = await partnerOn('STARTER')
    await prisma.customSubscription.create({ data: { partnerAccountId: on, featureOverrides: { ONLINE_PAYMENTS: true } } })
    expect((await checkChargeAllowed('reservation', { siteId: await seatSite(on, 1) })).allowed).toBe(true)

    const off = await partnerOn('PRO')
    const site = await seatSite(off, 1)
    await prisma.customSubscription.create({
      data: { partnerAccountId: off, featureOverrides: { ONLINE_PAYMENTS: false, FOOD_AND_BEVERAGE: false } },
    })
    expect(await checkChargeAllowed('reservation', { siteId: site })).toMatchObject({ allowed: false, feature: 'ONLINE_PAYMENTS' })
    expect(await checkFoodOrderingAllowed({ siteId: site })).toMatchObject({ allowed: false, feature: 'FOOD_AND_BEVERAGE' })
  })

  it('an unknown site fails closed', async () => {
    expect((await checkChargeAllowed('reservation', { siteId: 'nope' })).allowed).toBe(false)
  })
})
