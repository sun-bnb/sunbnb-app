/**
 * Guest-paid Sunbnb service fee — the server-side charge resolver (track 035, P3).
 *
 * THE one place that turns a payable (reservation, order, rental group, dine-in tab) into
 * `{ venueAmount, fee, guestTotal }`. Every charge point (Mollie routes, Stripe/Viva online,
 * card at the venue) and every price display resolves the fee here, so no app recomputes money
 * and collected === invoiced. The fee is the existing resolution: three-tier cascade, launch-offer
 * waiver (`chargeableServiceFee`), `serviceFeeForPayment` (fixed once per payment, percentage once
 * on the venue total) and, for sunbed / rental payments, the monthly cap ledger.
 *
 * `paymentAmount` stays the VENUE amount; the guest pays `venueAmount + fee` and the fee is
 * snapshotted on the payable (`guestServiceFee`) when the payment is created, so invoicing and
 * refunds read what was charged, never a recomputation. `guestServiceFee IS NULL` = a legacy
 * payable (fee taken out of the venue's price) — that branch stays everywhere (expand/contract).
 *
 * Modes: `'charge'` (default) reserves cap headroom (a side effect, idempotent per payable) and
 * must be followed by the snapshot write; `'preview'` is read-only and ignores the monthly cap
 * (no plan has one today) — for price display only.
 */
import prisma from '../index'
import { capSourceKey } from './commission-cap'
import {
  loadFeeContext,
  loadTabFeeContext,
  loadRestaurantFeeContext,
  calculateTabTotal,
  chargeableServiceFee,
  resolveServiceFee,
  serviceFeeForPayment,
  cappedCommission,
  rentalCapSourceKey,
  round,
} from './payment'
import { guestTotal } from './guest-fee'
import { ORDER_PROCESSING } from './reservation-status'

export type GuestChargeServiceCode = 'sunbed-rental' | 'food-and-beverage' | 'equipment-rental'
export type GuestChargeMode = 'charge' | 'preview'

export interface GuestCharge {
  /** What the venue receives and invoices (`paymentAmount`). */
  venueAmount: number
  /** The Sunbnb service fee on top (0 = waived / capped out). Snapshot it as `guestServiceFee`. */
  fee: number
  /** What the provider charges: `venueAmount + fee`. */
  guestTotal: number
  serviceCode: GuestChargeServiceCode
}

export interface FeeCtxLike {
  siteFees: Parameters<typeof resolveServiceFee>[0]
  partnerAccount: (Parameters<typeof chargeableServiceFee>[1] & {
    serviceFees: Parameters<typeof resolveServiceFee>[1]
  }) | null
  settingsFees: Parameters<typeof resolveServiceFee>[2]
  tier: Parameters<typeof resolveServiceFee>[4]
}

/** The cascade-resolved fee after the launch-offer waiver, identical to every charge path. */
export function matchedFeeFor(ctx: FeeCtxLike, serviceCode: string, bookingCreatedAt: Date) {
  return chargeableServiceFee(
    resolveServiceFee(
      ctx.siteFees,
      ctx.partnerAccount?.serviceFees ?? [],
      ctx.settingsFees,
      serviceCode,
      ctx.tier,
    ),
    ctx.partnerAccount,
    bookingCreatedAt,
  )
}

/** Cascade + waiver + per-payment rule (uncapped codes: F&B). */
export function commissionFor(
  ctx: FeeCtxLike,
  serviceCode: string,
  amount: number,
  bookingCreatedAt: Date,
): number {
  return serviceFeeForPayment(matchedFeeFor(ctx, serviceCode, bookingCreatedAt), { total: amount })
}

/** Sunbed / rental fee with the CR-002 monthly cap (`charge` reserves headroom under `sourceKey`). */
export async function cappedCommissionFor(
  ctx: FeeCtxLike,
  siteId: string,
  serviceCode: 'sunbed-rental' | 'equipment-rental',
  amount: number,
  bookingCreatedAt: Date,
  sourceKey: string,
  mode: GuestChargeMode = 'charge',
): Promise<number> {
  const fee = matchedFeeFor(ctx, serviceCode, bookingCreatedAt)
  const uncapped = serviceFeeForPayment(fee, { total: amount })
  if (mode === 'preview') return uncapped
  return cappedCommission('reserve', {
    siteId,
    serviceCode,
    fee,
    partnerAccount: ctx.partnerAccount as Parameters<typeof cappedCommission>[1]['partnerAccount'],
    uncapped,
    sourceKey,
  })
}

export function feeCtxFromSite(ctx: Awaited<ReturnType<typeof loadFeeContext>>): FeeCtxLike {
  return {
    siteFees: ctx.site.serviceFees,
    partnerAccount: ctx.partnerAccount as FeeCtxLike['partnerAccount'],
    settingsFees: ctx.settings?.serviceFees ?? [],
    tier: ctx.partnerAccount?.subscription?.plan?.tier ?? null,
  }
}

export function feeCtxFromTab(ctx: Awaited<ReturnType<typeof loadTabFeeContext>>): FeeCtxLike {
  return {
    siteFees: ctx.siteFees,
    partnerAccount: ctx.partnerAccount as FeeCtxLike['partnerAccount'],
    settingsFees: ctx.settings?.serviceFees ?? [],
    tier: ctx.tier,
  }
}

function charge(venueAmount: number, fee: number, serviceCode: GuestChargeServiceCode): GuestCharge {
  const v = round(venueAmount)
  const f = v > 0 ? round(Math.max(0, fee)) : 0
  return { venueAmount: v, fee: f, guestTotal: guestTotal(v, f), serviceCode }
}

/** A sunbed reservation, from its DB `paymentAmount`. Throws when the reservation does not exist. */
export async function guestChargeForReservation(
  reservationId: string,
  opts: { mode?: GuestChargeMode } = {},
): Promise<GuestCharge> {
  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { id: true, siteId: true, paymentAmount: true, createdAt: true },
  })
  if (!r) throw new Error(`Reservation not found: ${reservationId}`)
  const amount = round(r.paymentAmount ?? 0)
  if (amount <= 0) return charge(0, 0, 'sunbed-rental')
  const ctx = await loadFeeContext(r.siteId, 'sunbed-rental')
  const fee = await cappedCommissionFor(
    feeCtxFromSite(ctx), r.siteId, 'sunbed-rental', amount, r.createdAt,
    capSourceKey('reservation', r.id), opts.mode,
  )
  return charge(amount, fee, 'sunbed-rental')
}

/** A rental payment group (1-20 bookings, one site): the fee is once for the whole group. */
export async function guestChargeForRental(
  bookingIds: string[],
  opts: { mode?: GuestChargeMode } = {},
): Promise<GuestCharge> {
  const bookings = await prisma.rentalBooking.findMany({ where: { id: { in: bookingIds } } })
  if (bookings.length === 0 || bookings.length !== bookingIds.length) {
    throw new Error('One or more rental bookings not found')
  }
  const first = bookings[0]!
  const amount = round(bookings.reduce((sum, b) => sum + (b.paymentAmount ?? 0), 0))
  if (amount <= 0) return charge(0, 0, 'equipment-rental')
  const ctx = await loadFeeContext(first.siteId, 'equipment-rental')
  const fee = await cappedCommissionFor(
    feeCtxFromSite(ctx), first.siteId, 'equipment-rental', amount, first.createdAt,
    rentalCapSourceKey(bookings.map((b) => b.id)), opts.mode,
  )
  return charge(amount, fee, 'equipment-rental')
}

/** A sunbed F&B order (site-anchored; tab orders pay through the tab). */
export async function guestChargeForOrder(orderId: string): Promise<GuestCharge> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, siteId: true, paymentAmount: true, createdAt: true },
  })
  if (!order || !order.siteId) throw new Error(`Order not found or not site-anchored: ${orderId}`)
  const amount = round(order.paymentAmount ?? 0)
  if (amount <= 0) return charge(0, 0, 'food-and-beverage')
  const ctx = await loadFeeContext(order.siteId, 'food-and-beverage')
  return charge(amount, commissionFor(feeCtxFromSite(ctx), 'food-and-beverage', amount, order.createdAt), 'food-and-beverage')
}

/** A dine-in tab: the venue total is `calculateTabTotal(...).payableTotal` (unpaid, non-void orders). */
export async function guestChargeForTab(tabId: string): Promise<GuestCharge> {
  const totals = await calculateTabTotal(tabId)
  return charge(totals.payableTotal, totals.serviceFee, 'food-and-beverage')
}

/**
 * Display helper: the fee a guest would pay RIGHT NOW at a venue's site for `serviceCode`
 * (launch-offer waiver evaluated now). `venueAmount` matters only for a percentage fee (Custom
 * plans); a fixed fee ignores it. Read-only, never reserves cap headroom, ignores the cap.
 */
export async function guestFeeForSite(
  siteId: string,
  serviceCode: GuestChargeServiceCode,
  venueAmount = 0,
): Promise<{ fee: number; guestTotal: number }> {
  const ctx = await loadFeeContext(siteId, serviceCode)
  const fee = commissionFor(feeCtxFromSite(ctx), serviceCode, venueAmount, new Date())
  return { fee, guestTotal: guestTotal(venueAmount, fee) }
}

/** Display helper for a restaurant / dine-in tab (`siteId` set for a linked venue). */
export async function guestFeeForRestaurant(
  target: { restaurantId: string; siteId?: string | null },
  venueAmount = 0,
): Promise<{ fee: number; guestTotal: number }> {
  const ctx = target.siteId
    ? await loadTabFeeContext({ siteId: target.siteId, restaurantId: target.restaurantId }, 'food-and-beverage')
    : await loadRestaurantFeeContext(target.restaurantId, 'food-and-beverage')
  const fee = commissionFor(feeCtxFromTab(ctx), 'food-and-beverage', venueAmount, new Date())
  return { fee, guestTotal: guestTotal(venueAmount, fee) }
}

// ─── Sanctioned snapshot writers (single write with the paymentRef) ─────────

/** Order: ref + `processing` + the fee snapshot in ONE update (Mollie route and `createOnlineCheckout`). */
export async function markOrderCheckoutStarted(
  orderId: string,
  paymentRef: string,
  guestServiceFee: number,
): Promise<void> {
  await prisma.order.update({
    where: { id: orderId },
    data: { paymentRef, status: ORDER_PROCESSING, guestServiceFee },
  })
}

/** Tab: ref + the fee snapshot in ONE update (status stays pending_payment). */
export async function markTabCheckoutStarted(
  tabId: string,
  paymentRef: string,
  guestServiceFee: number,
): Promise<void> {
  await prisma.tableTab.update({ where: { id: tabId }, data: { paymentRef, guestServiceFee } })
}
