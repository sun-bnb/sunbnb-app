import { prisma } from './setup'

let counter = 0
function nextId() {
  return `test-${++counter}-${Date.now()}`
}

export function resetCounter() {
  counter = 0
}

export async function createTestUser(overrides: Record<string, any> = {}) {
  return prisma.user.create({
    data: {
      email: `test-${nextId()}@test.com`,
      name: 'Test Partner',
      ...overrides,
    },
  })
}

/**
 * Creates a PartnerAccount for the given user.
 * Required before createTestSubscription — Subscription references PartnerAccount by userId.
 *
 * The fixture grants a CustomSubscription override (online payments, F&B, off-platform
 * billing, a large hamaca limit) so suites do not depend on the default plan. Plan-gating
 * tests pass `{ planGated: true }` to get a bare Starter partner (no off-platform billing);
 * @repo/data's plan-gate integration tests pin the gate itself.
 */
export async function createTestPartnerAccount(
  userId: string,
  overrides: Record<string, any> = {}
) {
  const { planGated, ...rest } = overrides
  overrides = rest
  return prisma.partnerAccount.create({
    data: {
      ...(planGated
        ? {}
        : {
            customSubscription: {
              create: {
                featureOverrides: { ONLINE_PAYMENTS: true, FOOD_AND_BEVERAGE: true },
                maxHamacasPerSite: 100000,
              },
            },
          }),
      userId,
      firstName: 'Test',
      lastName: 'Partner',
      email: `partner-${nextId()}@test.com`,
      phoneNumber: '+358401234567',
      company: 'Test Company Oy',
      address: 'Test Street 1, Helsinki',
      ...overrides,
    },
  })
}

/**
 * Put a venue owner on the plan (tier PRO). Since 2026-11-27 an owner without a plan is
 * "not subscribed": it cannot take payments or make a site visible. Creates the
 * PartnerAccount when the suite did not; idempotent.
 */
export async function ensureOwnerOnPlan(userId: string) {
  const account =
    (await prisma.partnerAccount.findUnique({ where: { userId } })) ?? (await createTestPartnerAccount(userId))
  const plan = await prisma.subscriptionPlan.upsert({
    where: { tier: 'PRO' },
    update: {},
    create: { tier: 'PRO', name: 'Sunbnb', monthlyPrice: 29, maxSites: 999 },
  })
  await prisma.subscription.upsert({
    where: { partnerAccountId: account.userId },
    update: { planId: plan.id, status: 'ACTIVE' },
    create: { partnerAccountId: account.userId, planId: plan.id, status: 'ACTIVE' },
  })
}

/**
 * Creates a SubscriptionPlan + Subscription for the given partner account.
 * Grants the entitlements that come with the chosen tier (e.g. PRO/BUSINESS
 * both enable OFF_PLATFORM_BILLING).
 *
 * Requires a PartnerAccount to exist for the user first — call
 * createTestPartnerAccount() before this.
 */
export async function createTestSubscription(
  partnerAccountId: string,
  tier: 'STARTER' | 'PRO' | 'BUSINESS' = 'STARTER'
) {
  const plan = await prisma.subscriptionPlan.create({
    data: {
      tier,
      name: `${tier} Plan`,
      monthlyPrice: tier === 'STARTER' ? 9.99 : tier === 'PRO' ? 29.99 : 79.99,
      maxSites: tier === 'STARTER' ? 1 : tier === 'PRO' ? 5 : 20,
    },
  })

  const subscription = await prisma.subscription.create({
    data: {
      partnerAccountId,
      planId: plan.id,
      status: 'ACTIVE',
    },
  })

  return { plan, subscription }
}

/**
 * The platform's own business identity, on a `Settings` row.
 *
 * Needed by any test that expects a PLATFORM commission invoice. The fee-context
 * bootstrap (`ensureSettingsAndFee`) creates a `Settings` row when none exists,
 * but with NO company name or tax id — and since track 026 phase 3 the invoicing
 * code REFUSES to issue a commission invoice from an unconfigured platform rather
 * than stamping it "Platform Operator" with a NULL NIF, which is how the real
 * `PLATFORM-2026-00001` came to exist. So a test that wants two invoices has to
 * configure the platform, exactly as a real deployment does.
 */
export async function createTestPlatformIdentity(overrides: Record<string, any> = {}) {
  return prisma.settings.create({
    data: {
      country: 'ES',
      currency: 'EUR',
      vat: 21,
      companyName: 'Sunbnb España SL',
      vatId: 'ESB22435705',
      companyAddress: 'Fuengirola, Málaga',
      ...overrides,
    },
  })
}

export async function createTestSite(userId: string, overrides: Record<string, any> = {}) {
  return prisma.site.create({
    data: {
      userId,
      name: 'Test Beach',
      locationLat: '60.1699',
      locationLng: '24.9384',
      price: 10.0,
      vat: 25.5,
      ...overrides,
    },
  })
}

export async function createTestInventoryItem(
  userId: string,
  siteId: string,
  overrides: Record<string, any> = {}
) {
  return prisma.inventoryItem.create({
    data: {
      userId,
      siteId,
      number: overrides.number ?? 1,
      locationLat: '60.1699',
      locationLng: '24.9384',
      status: 'active',
      category: 'standard',
      ...overrides,
    },
  })
}

export async function createTestProduct(
  siteId: string,
  overrides: Record<string, any> = {}
) {
  return prisma.product.create({
    data: {
      siteId,
      name: 'Test Drink',
      price: 8.0,
      tax: 14,
      totalPrice: 9.12,
      active: true,
      ...overrides,
    },
  })
}

export async function createTestRentalItem(
  siteId: string,
  overrides: Record<string, any> = {}
) {
  return prisma.rentalItem.create({
    data: {
      siteId,
      name: 'Beach Umbrella',
      totalQuantity: 10,
      pricePerDay: 15.0,
      active: true,
      ...overrides,
    },
  })
}

/**
 * Creates a real SecurityToken row in sunbnb_test.
 *
 * @param userId    - The user who owns the token (must match site.userId for ownership checks)
 * @param resources - The resource scopes on the token (e.g. ['all'], ['manage_site'], ['all','manage_site'])
 * @param expiresOffsetMs - Milliseconds from now for expiry. Positive = future (valid), negative = past (expired).
 *                          Defaults to +24 hours (valid).
 */
export async function createTestSecurityToken(
  userId: string,
  resources: string[] = ['all'],
  expiresOffsetMs: number = 24 * 60 * 60 * 1000
) {
  return prisma.securityToken.create({
    data: {
      userId,
      resources,
      expires: new Date(Date.now() + expiresOffsetMs),
    },
  })
}

// ─── Restaurant fixtures ─────────────────────────────────────────────────────

/**
 * Creates a Restaurant owned by the given partner account. The restaurant is
 * site-linked by default (pass `siteId: undefined` to make it standalone).
 */
export async function createTestRestaurant(
  partnerAccountId: string,
  overrides: Record<string, any> = {}
) {
  return prisma.restaurant.create({
    data: {
      partnerAccountId,
      name: 'Test Restaurant',
      slug: `test-restaurant-${nextId()}`,
      ...overrides,
    },
  })
}

/**
 * Creates a Table inside a restaurant with sensible defaults.
 */
export async function createTestTable(
  restaurantId: string,
  overrides: Record<string, any> = {}
) {
  const number = overrides.number ?? 1
  const { number: _n, ...rest } = overrides
  return prisma.table.create({
    data: {
      restaurantId,
      number,
      capacity: 4,
      shape: 'square',
      status: 'active',
      ...rest,
    },
  })
}

/**
 * Creates a TableReservation for integration tests.
 *
 * Defaults: confirmed status, expected operational status, no deposit.
 * Pass `depositStatus`, `depositAmount`, and `paymentRef` to create a
 * held-deposit booking that can be charged.
 */
export async function createTestTableReservation(
  restaurantId: string,
  overrides: Record<string, any> = {}
) {
  const from = overrides.from ?? new Date(Date.now() + 2 * 60 * 60 * 1000) // 2h from now
  const to = overrides.to ?? new Date(Date.now() + 4 * 60 * 60 * 1000)     // 4h from now
  const { from: _f, to: _t, ...rest } = overrides
  return prisma.tableReservation.create({
    data: {
      restaurantId,
      from,
      to,
      partySize: 2,
      guestName: 'Test Guest',
      guestEmail: 'guest@test.com',
      status: 'confirmed',
      operationalStatus: 'expected',
      depositStatus: 'none',
      ...rest,
    },
  })
}

/**
 * Creates a RentalBooking for a given rental item + user + site.
 *
 * Defaults: status='complete' (active/paid booking), operationalStatus='reserved',
 * durationType='hours'. Override `status` to 'pending' for in-flight bookings, etc.
 */
export async function createTestRentalBooking(
  userId: string,
  siteId: string,
  rentalItemId: string,
  overrides: Record<string, any> = {}
) {
  const from = overrides.from ?? new Date(Date.now() + 60 * 60 * 1000)          // 1h from now
  const to = overrides.to ?? new Date(Date.now() + 3 * 60 * 60 * 1000)          // 3h from now
  const { from: _f, to: _t, ...rest } = overrides
  return prisma.rentalBooking.create({
    data: {
      userId,
      siteId,
      rentalItemId,
      from,
      to,
      quantity: 1,
      durationType: 'hours',
      totalPrice: 30.0,
      status: 'complete',
      operationalStatus: 'reserved',
      ...rest,
    },
  })
}

export async function createTestReservation(
  userId: string,
  siteId: string,
  itemIds: string[],
  overrides: Record<string, any> = {}
) {
  const from = overrides.from ?? new Date()
  const to = overrides.to ?? new Date(Date.now() + 4 * 60 * 60 * 1000)
  const { from: _f, to: _t, ...rest } = overrides

  return prisma.reservation.create({
    data: {
      userId,
      siteId,
      from,
      to,
      type: 'days',
      status: 'pending',
      paymentAmount: 20.0,
      items: { connect: itemIds.map((id) => ({ id })) },
      ...rest,
    },
    include: { items: true },
  })
}

/**
 * Two seats forming one paired UNIT — i.e. sharing a `SunbedGroup`, which is
 * how every real row in dev, test and production is shaped (track 021 P0).
 * The legacy `pairId` self-relation is deliberately NOT set: since track 021
 * P1, grouping is the only pairing representation.
 */
export async function createTestPairedUnit(
  userId: string,
  siteId: string,
  numbers: [number, number] = [1, 2],
  overrides: Record<string, any> = {}
) {
  const group = await prisma.sunbedGroup.create({ data: { siteId } })
  const itemA = await createTestInventoryItem(userId, siteId, {
    number: numbers[0], sunbedGroupId: group.id, ...overrides,
  })
  const itemB = await createTestInventoryItem(userId, siteId, {
    number: numbers[1], sunbedGroupId: group.id, ...overrides,
  })
  return { group, itemA, itemB }
}
