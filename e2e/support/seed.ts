import { prisma } from './prisma'
import { e2eId } from './ids'

// Typed seed builders for the e2e suite (track 036). Row shapes mirror
// packages/data/src/test/fixtures.ts, which cannot be imported (it binds to sunbnb_test).
//
// Two lifetimes:
//   - PERSISTENT partners, one per payment rail, upserted by global setup (`ensurePartners`) and
//     never swept: User + PartnerAccount (`isTestAccount`) + a Subscription on the existing PRO
//     plan row. The plan gate (`@repo/data/plan-gate`) needs ONLINE_PAYMENTS for every booking,
//     paid or pay-on-site, and reads it from the plan the subscription points at.
//   - PER-TEST rows (sites, seats, units, site-level fees, manage tokens) with fresh `ce2e…` ids;
//     the sweep deletes them by that prefix.

export type PartnerKind = 'demo'

export interface PartnerHandle {
  kind: PartnerKind
  /** `User.id` = `PartnerAccount.userId` = `Site.userId` = `Invoice.accountId`. */
  userId: string
  email: string
  company: string
}

// Fixed ids (25 chars, `ce2e` prefix) so workers can use the handles without a DB read. The
// email domain is NOT the guest domain, so the guest sweep can never match a partner.
export const PARTNERS: Record<PartnerKind, PartnerHandle> = {
  demo: {
    kind: 'demo',
    userId: 'ce2e0partner0demo00000001',
    email: 'demo@partner.e2e.sunbnb.invalid',
    company: 'E2E Demo Beach SL',
  },
}

export const E2E_VAT = 21
export const DEFAULT_FEE = 0.49

/** Upsert the persistent partner of a rail. Called once per run from global setup (not per worker). */
export async function seedPartner(kind: PartnerKind): Promise<PartnerHandle> {
  const partner = PARTNERS[kind]
  const plan = await prisma.subscriptionPlan.findUnique({ where: { tier: 'PRO' } })
  if (!plan) {
    throw new Error('No SubscriptionPlan row with tier PRO in the dev database — seed the plans first.')
  }

  await prisma.user.upsert({
    where: { id: partner.userId },
    update: {},
    create: { id: partner.userId, email: partner.email, name: `E2E ${kind} partner` },
  })
  await prisma.partnerAccount.upsert({
    where: { userId: partner.userId },
    update: { isTestAccount: true },
    create: {
      userId: partner.userId,
      firstName: 'E2E',
      lastName: kind,
      email: partner.email,
      phoneNumber: '+34600000000',
      company: partner.company,
      address: 'Paseo E2E 1',
      city: 'Málaga',
      postalCode: '29001',
      country: 'ES',
      businessId: 'ESB00000000',
      isTestAccount: true,
    },
  })
  await prisma.subscription.upsert({
    where: { partnerAccountId: partner.userId },
    update: { planId: plan.id, status: 'ACTIVE' },
    create: { partnerAccountId: partner.userId, planId: plan.id, status: 'ACTIVE' },
  })
  return partner
}

export async function ensurePartners(kinds: PartnerKind[]): Promise<void> {
  for (const kind of kinds) await seedPartner(kind)
}

// ─── Site ────────────────────────────────────────────────────────────────────

export interface SiteHandle {
  id: string
  name: string
  partner: PartnerHandle
  paid: boolean
  /** Venue price per sunbed per day (0 on a pay-at-the-venue site). */
  price: number
  /** The guest service fee this site resolves to (site-level fee row; 0 on an unpaid site). */
  fee: number
  timeZone: string
}

export interface SeedSiteInput {
  /** The rail. `demo` = demo mode (the provider column is irrelevant, left at its default). */
  provider: PartnerKind
  paid: boolean
  /** Venue price per sunbed per day; required for a paid site. */
  price?: number
  /**
   * Fixed Sunbnb service fee for sunbed bookings, as a SITE-level `ServiceFee` row — the top of
   * the cascade (site → partnerAccount → settings), so the fee is deterministic whatever the dev
   * database's platform fees say, and the row dies with the site. 0 = waived. Paid sites only.
   */
  fee?: number
  label?: string
}

/**
 * A bookable site: `status: 'active'`, a time zone (day anchoring), and for a paid site
 * `type: 'paid'` + price + VAT (what `saveReservationForMultipleItems` requires). Working hours
 * are not needed for day bookings.
 */
export async function seedSite(input: SeedSiteInput): Promise<SiteHandle> {
  const partner = PARTNERS[input.provider]
  const id = e2eId()
  const price = input.paid ? (input.price ?? 10) : 0
  const fee = input.paid ? (input.fee ?? DEFAULT_FEE) : 0
  const name = `E2E ${input.label ?? (input.paid ? 'Paid' : 'Free')} Beach ${id.slice(-5)}`
  const timeZone = 'Europe/Madrid'

  await prisma.site.create({
    data: {
      id,
      userId: partner.userId,
      name,
      locationLat: '36.7213',
      locationLng: '-4.4214',
      status: 'active',
      timeZone,
      type: input.paid ? 'paid' : 'unpaid',
      price: input.paid ? price : null,
      vat: E2E_VAT,
    },
  })

  if (input.paid) {
    // The fee invoice takes its VAT rate and country from the fee row's Settings.
    const settings =
      (await prisma.settings.findFirst({ where: { country: 'ES' } })) ?? (await prisma.settings.findFirst())
    if (!settings) throw new Error('No Settings row in the dev database — cannot seed a service fee.')
    await prisma.serviceFee.create({
      data: {
        id: e2eId(),
        settingsId: settings.id,
        siteId: id,
        serviceCode: 'sunbed-rental',
        chargeType: 'fixed',
        feeAmount: fee,
      },
    })
  }

  return { id, name, partner, paid: input.paid, price, fee, timeZone }
}

// ─── Seats ───────────────────────────────────────────────────────────────────

export interface SeatHandle {
  id: string
  number: number
}

/**
 * `count` active sunbeds in parcel 1. `unit: true` puts them under ONE `SunbedGroup` (a parasol
 * unit): the booking page preselects a whole free unit, so a 2-seat unit gives a deterministic
 * multi-seat booking, and a single ungrouped seat a deterministic one-seat booking.
 */
export async function seedSeats(
  site: SiteHandle,
  count: number,
  opts: { unit?: boolean } = {},
): Promise<SeatHandle[]> {
  let sunbedGroupId: string | null = null
  if (opts.unit) {
    sunbedGroupId = e2eId()
    await prisma.sunbedGroup.create({ data: { id: sunbedGroupId, siteId: site.id, parcel: 1, row: 1, seq: 1 } })
  }
  const seats: SeatHandle[] = []
  for (let i = 0; i < count; i++) {
    const seat = { id: e2eId(), number: 10101 + i }
    await prisma.inventoryItem.create({
      data: {
        id: seat.id,
        userId: site.partner.userId,
        siteId: site.id,
        number: seat.number,
        locationLat: '36.72130',
        locationLng: (-4.4214 + i * 0.00012).toFixed(5),
        status: 'active',
        category: 'standard',
        group: 1,
        sunbedGroupId,
      },
    })
    seats.push(seat)
  }
  return seats
}

// ─── Manage token ────────────────────────────────────────────────────────────

/** A `SecurityToken` for the session-less partner manage page (`?key=<id>`), valid for a day. */
export async function seedManageToken(partner: PartnerHandle): Promise<{ id: string }> {
  const id = e2eId()
  await prisma.securityToken.create({
    data: { id, userId: partner.userId, expires: new Date(Date.now() + 24 * 60 * 60 * 1000) },
  })
  return { id }
}
