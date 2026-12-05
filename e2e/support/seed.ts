import { randomBytes } from 'crypto'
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

/**
 * `demo` = demo mode (provider irrelevant). `viva` = live mode on the in-repo Viva stub: a
 * synthetic, "verified" Viva merchant — what `createOnlineCheckout` (`vivaMerchantId` +
 * `vivaVerificationStatus === 'verified'`), the readiness rules (`vivaAccountId` too) and the
 * card-present `collect.start` (`vivaMerchantId`) read. No real Viva account exists behind it.
 */
export type PartnerKind = 'demo' | 'viva'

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
  viva: {
    kind: 'viva',
    userId: 'ce2e0partner0viva00000001',
    email: 'viva@partner.e2e.sunbnb.invalid',
    company: 'E2E Viva Beach SL',
  },
}

/** Provider columns of the persistent partner of a rail (`PartnerAccount`). */
const PARTNER_PROVIDER_COLUMNS: Record<PartnerKind, Record<string, unknown>> = {
  demo: {},
  viva: {
    paymentProvider: 'viva',
    vivaAccountId: 'e2e-viva-account',
    vivaMerchantId: 'e2e-viva-merchant',
    vivaVerificationStatus: 'verified',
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
    update: { isTestAccount: true, ...PARTNER_PROVIDER_COLUMNS[kind] },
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
      ...PARTNER_PROVIDER_COLUMNS[kind],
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
  /** `Site.code` (`S-XXXXXX`), the key of the printed QR routes `/q/[site]…`; null when not asked for. */
  code: string | null
  /** `Site.slug`, the key of the brand page `/s/[slug]`; null when not asked for. */
  slug: string | null
}

export interface SeedSiteInput {
  /**
   * The rail. `demo` = demo mode (the provider column is irrelevant, left at its default);
   * `viva` writes `Site.paymentProvider = 'viva'` (the EFFECTIVE provider every route resolves).
   * NOTE the Viva adapter refuses a zero fee on a sale (viva-adapter.ts): seed every fee > 0.
   */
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
  /** Mint a `Site.code` so the canonical QR routes resolve (and the legacy POS routes redirect). */
  code?: boolean
  /** Give the site a slug so `/s/[slug]` (the standard branded page) resolves. */
  slug?: boolean
  /** `Site.features`; the column default is `['sunbeds']`. */
  features?: string[]
  /** `Site.orderPaymentType` — how F&B orders are paid (see seedProducts). */
  orderPaymentType?: string
  /** `Site.appSalesEnabled` — the F&B menu on the reservation page needs it. */
  appSales?: boolean
  /** `Site.rentalPaymentType` (`'paid'` charges rentals online; default falls back to `type`). */
  rentalPaymentType?: string
  /** Extra fixed site-level fee rows, by `ServiceFee.serviceCode` (e.g. the F&B / rental codes). */
  fees?: Record<string, number>
}

// Crockford alphabet of `@repo/data/site-code` (no I, L, O, U).
const SITE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
function siteCode(): string {
  let body = ''
  for (const byte of randomBytes(6)) body += SITE_CODE_ALPHABET[byte & 31]
  return `S-${body}`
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
  const code = input.code ? siteCode() : null
  const slug = input.slug ? `e2e-${id.slice(4)}` : null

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
      ...(input.provider === 'viva' ? { paymentProvider: 'viva' } : {}),
      code,
      slug,
      ...(input.features ? { features: input.features } : {}),
      ...(input.orderPaymentType ? { orderPaymentType: input.orderPaymentType } : {}),
      ...(input.rentalPaymentType ? { rentalPaymentType: input.rentalPaymentType } : {}),
      ...(input.appSales ? { appSalesEnabled: true } : {}),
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
  for (const [serviceCode, feeAmount] of Object.entries(input.fees ?? {})) {
    await seedSiteFee(id, serviceCode, feeAmount)
  }

  return { id, name, partner, paid: input.paid, price, fee, timeZone, code, slug }
}

/** A fixed SITE-level `ServiceFee` row (top of the cascade) for one service code. */
export async function seedSiteFee(siteId: string, serviceCode: string, feeAmount: number): Promise<void> {
  const settings =
    (await prisma.settings.findFirst({ where: { country: 'ES' } })) ?? (await prisma.settings.findFirst())
  if (!settings) throw new Error('No Settings row in the dev database — cannot seed a service fee.')
  await prisma.serviceFee.create({
    data: { id: e2eId(), settingsId: settings.id, siteId, serviceCode, chargeType: 'fixed', feeAmount },
  })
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
    // `resources` must name the surface: the manage page takes 'all' or 'manage_site', the
    // restaurant orders page only 'all' (the column default is []).
    data: { id, userId: partner.userId, resources: ['all'], expires: new Date(Date.now() + 24 * 60 * 60 * 1000) },
  })
  return { id }
}

// ─── F&B products (site menu, ordered from /reservations/[id]) ───────────────

export interface ProductHandle {
  id: string
  name: string
  /** Gross price the guest sees (`Product.totalPrice`). */
  gross: number
}

/**
 * Active `Product` rows on a site. `price` is net, `tax` the VAT RATE (%), `totalPrice` gross.
 * The "Food & Drinks" button on the reservation page additionally needs `Site.appSalesEnabled`
 * and a resolvable `food-and-beverage` service fee (seed one with `fees`), and paid ordering
 * needs `orderPaymentType ?? type` to be exactly `'paid'`.
 */
export async function seedProducts(
  site: SiteHandle,
  items: Array<{ name: string; gross: number; category?: string }>,
): Promise<ProductHandle[]> {
  const out: ProductHandle[] = []
  for (const item of items) {
    const id = e2eId()
    const net = Math.round((item.gross / 1.1) * 100) / 100
    await prisma.product.create({
      data: {
        id,
        siteId: site.id,
        name: item.name,
        price: net,
        tax: 10,
        totalPrice: item.gross,
        category: item.category ?? 'food',
      },
    })
    out.push({ id, name: item.name, gross: item.gross })
  }
  return out
}

// ─── Rental items ────────────────────────────────────────────────────────────

export interface RentalItemHandle {
  id: string
  name: string
  pricePerDay: number | null
  pricePerHour: number | null
  totalQuantity: number
}

/**
 * Active `RentalItem` rows. The site needs `features` to include `'rentals'`. Items priced per
 * day only pin the funnel to DAYS mode (no Hours/Days toggle, no working hours needed).
 */
export async function seedRentalItems(
  site: SiteHandle,
  items: Array<{ name: string; pricePerDay?: number; pricePerHour?: number; totalQuantity?: number }>,
): Promise<RentalItemHandle[]> {
  const out: RentalItemHandle[] = []
  for (const item of items) {
    const row = {
      id: e2eId(),
      name: item.name,
      pricePerDay: item.pricePerDay ?? null,
      pricePerHour: item.pricePerHour ?? null,
      totalQuantity: item.totalQuantity ?? 3,
    }
    await prisma.rentalItem.create({ data: { ...row, siteId: site.id, category: 'other', active: true } })
    out.push(row)
  }
  return out
}

// ─── Restaurant (dine-in tabs, table bookings) ───────────────────────────────

export interface RestaurantHandle {
  id: string
  name: string
  slug: string
  /** The linked site, when there is one (the fee then resolves through the SITE rail). */
  siteId: string | null
  tables: Array<{ id: string; number: number; capacity: number }>
  menu: Array<{ id: string; name: string; gross: number }>
}

export interface SeedRestaurantInput {
  partner: PartnerHandle
  /** Link the restaurant to this site (`Restaurant.siteId` + `Site.restaurantId`). */
  site?: SiteHandle
  dineIn?: boolean
  tables?: Array<{ capacity: number; requiresDeposit?: boolean; depositPerGuest?: number }>
  menu?: Array<{ name: string; gross: number }>
  /** `'deposit'` + a table with `requiresDeposit` makes an online booking carry a deposit. */
  noShowPolicy?: 'none' | 'deposit'
  /** Open 00:00–23:59 every day, so a slot always exists for table bookings. */
  alwaysOpen?: boolean
}

/**
 * A restaurant with tables and a menu. Ids are `ce2e…` (menu item ids must be CUID-shaped or
 * placing an order fails with "Invalid product ID"). The `restaurants` feature flag defaults to
 * ON in development; dine-in and bookings also need the partner's plan (`FOOD_AND_BEVERAGE`),
 * which the persistent PRO partner has.
 */
export async function seedRestaurant(input: SeedRestaurantInput): Promise<RestaurantHandle> {
  const id = e2eId()
  const name = `E2E Bistro ${id.slice(-5)}`
  const slug = `e2e-${id.slice(4)}`
  await prisma.restaurant.create({
    data: {
      id,
      slug,
      name,
      partnerAccountId: input.partner.userId,
      siteId: input.site?.id ?? null,
      timeZone: 'Europe/Madrid',
      dineInEnabled: input.dineIn ?? false,
      noShowPolicy: input.noShowPolicy ?? 'none',
    },
  })
  if (input.site) await prisma.site.update({ where: { id: input.site.id }, data: { restaurantId: id } })

  const tables: RestaurantHandle['tables'] = []
  for (const [i, t] of (input.tables ?? [{ capacity: 4 }]).entries()) {
    const table = { id: e2eId(), number: i + 1, capacity: t.capacity }
    await prisma.table.create({
      data: {
        ...table,
        restaurantId: id,
        status: 'active',
        requiresDeposit: t.requiresDeposit ?? null,
        depositPerGuest: t.depositPerGuest ?? null,
      },
    })
    tables.push(table)
  }

  const menu: RestaurantHandle['menu'] = []
  for (const [i, m] of (input.menu ?? []).entries()) {
    const item = { id: e2eId(), name: m.name, gross: m.gross }
    await prisma.menuItem.create({
      data: {
        id: item.id,
        restaurantId: id,
        name: m.name,
        price: Math.round((m.gross / 1.1) * 100) / 100,
        tax: 10,
        totalPrice: m.gross,
        category: 'main',
        displayOrder: i,
      },
    })
    menu.push(item)
  }

  if (input.alwaysOpen) {
    for (let day = 0; day < 7; day++) {
      await prisma.restaurantHours.create({
        data: { id: e2eId(), restaurantId: id, day, openTime: '00:00', closeTime: '23:59' },
      })
    }
  }

  return { id, name, slug, siteId: input.site?.id ?? null, tables, menu }
}

// ─── A booking that already exists ───────────────────────────────────────────

/**
 * A sunbed reservation written straight into the DB for today (venue-day bounds are close
 * enough in UTC for the flows that start from an existing booking: F&B ordering, recovery).
 * Owned by an anonymous guest (`anonId`); `userId` is the site owner, as the booking action
 * writes for anonymous guests.
 */
export async function seedReservation(
  site: SiteHandle,
  seats: SeatHandle[],
  opts: { anonId: string; status?: string; guestEmail?: string; paymentAmount?: number },
): Promise<{ id: string; from: Date; to: Date }> {
  const id = e2eId()
  const from = new Date()
  from.setHours(0, 0, 0, 0)
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000 - 1)
  await prisma.reservation.create({
    data: {
      id,
      userId: site.partner.userId,
      siteId: site.id,
      status: opts.status ?? 'complete',
      type: 'days',
      from,
      to,
      anonId: opts.anonId,
      guestEmail: opts.guestEmail ?? null,
      paymentAmount: opts.paymentAmount ?? null,
      items: { connect: seats.map((s) => ({ id: s.id })) },
    },
  })
  return { id, from, to }
}

// ─── Employee (manage-grid worker) ───────────────────────────────────────────

/** An active `Employee` of the partner account. Optional for every manage action (no PIN, no till session). */
export async function seedEmployee(partner: PartnerHandle, name = 'E2E Worker'): Promise<{ id: string; name: string }> {
  const id = e2eId()
  await prisma.employee.create({ data: { id, accountId: partner.userId, name, active: true } })
  return { id, name }
}

// ─── Viva Cloud Terminal (card-present) ──────────────────────────────────────

/**
 * A `VivaTerminal` bound to the site (`terminalId` is globally unique; `cashRegisterId` = the
 * site id, as `registerVivaTerminal` writes it). Cascades with the site.
 */
export async function seedVivaTerminal(
  site: SiteHandle,
  label = 'E2E Terminal',
): Promise<{ id: string; terminalId: string; label: string }> {
  const id = e2eId()
  const terminalId = `e2e-${id.slice(4)}`
  await prisma.vivaTerminal.create({ data: { id, siteId: site.id, terminalId, label, cashRegisterId: site.id } })
  return { id, terminalId, label }
}
