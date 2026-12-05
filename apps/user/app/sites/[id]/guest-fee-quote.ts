'use server'

/**
 * Guest service fee quotes for price DISPLAY (track 035). The EU drip-pricing ban means the
 * guest must see the Sunbnb service fee and the total before the pay step, not only on the
 * provider's page. These actions only read; the amount actually charged is always resolved again
 * server-side at charge time (`guestChargeFor*`), so nothing returned here is trusted by a payment.
 */

import prisma from '@repo/data/PrismaCient'
import { guestFeeForSite } from '@repo/data/guest-charge'
import { reservationListPrice } from '@repo/data/reservation-price'
import { siteAnchoredDay } from '@repo/data/site-day'
import { round } from '@repo/data/payment'
import { isValidEntityId } from '@/app/api/_lib/payment-ids'

export type GuestFeeServiceCode = 'sunbed-rental' | 'food-and-beverage' | 'equipment-rental'
const SERVICE_CODES: readonly string[] = ['sunbed-rental', 'food-and-beverage', 'equipment-rental']

export interface GuestFeeQuote {
  /** The venue's price. */
  venueAmount: number
  /** The Sunbnb service fee on top (0 = none). */
  fee: number
  /** What the guest pays. */
  guestTotal: number
}

/** The fee on a known venue amount (rental cart, F&B order, a sunbed reservation's `paymentAmount`). */
export async function quoteGuestFee(input: {
  siteId: string
  serviceCode: GuestFeeServiceCode
  venueAmount: number
}): Promise<GuestFeeQuote | null> {
  const { siteId, serviceCode, venueAmount } = input
  if (!isValidEntityId(siteId) || !SERVICE_CODES.includes(serviceCode)) return null
  if (!Number.isFinite(venueAmount) || venueAmount <= 0 || venueAmount > 100_000) return null
  try {
    const amount = round(venueAmount)
    const { fee, guestTotal } = await guestFeeForSite(siteId, serviceCode, amount)
    return { venueAmount: amount, fee, guestTotal }
  } catch (err) {
    console.error('[quoteGuestFee] failed', err)
    return null
  }
}

/**
 * The price of a sunbed selection for a civil-day range (YYYY-MM-DD, inclusive), priced from the
 * DB exactly as `saveReservationForMultipleItems` does. Null for a venue that takes no online
 * payment (a pay-at-the-venue booking carries no Sunbnb fee) or an invalid input.
 */
export async function quoteSunbedBooking(input: {
  siteId: string
  itemIds: string[]
  from: string
  to: string
}): Promise<GuestFeeQuote | null> {
  const { siteId, itemIds, from, to } = input
  if (!isValidEntityId(siteId) || !Array.isArray(itemIds) || itemIds.length === 0 || itemIds.length > 200) return null
  if (!itemIds.every((id) => typeof id === 'string' && isValidEntityId(id))) return null
  try {
    const site = await prisma.site.findUnique({ where: { id: siteId } })
    if (!site || site.type !== 'paid' || !site.price) return null
    const tz = {
      timeZone: site.timeZone ?? null,
      latitude: site.locationLat ? parseFloat(site.locationLat) : undefined,
      longitude: site.locationLng ? parseFloat(site.locationLng) : undefined,
    }
    const start = siteAnchoredDay(tz, from).start
    const end = siteAnchoredDay(tz, to).end
    if (!(start < end)) return null
    const dbItems = await prisma.inventoryItem.findMany({
      where: { id: { in: itemIds }, siteId },
      select: { id: true, price: true },
    })
    const prices = new Map(dbItems.map((i) => [i.id, i.price]))
    const venueAmount = reservationListPrice({
      sitePrice: site.price,
      itemPrices: itemIds.map((id) => prices.get(id) ?? null),
      from: start,
      to: end,
    })
    if (venueAmount <= 0) return null
    const { fee, guestTotal } = await guestFeeForSite(siteId, 'sunbed-rental', venueAmount)
    return { venueAmount, fee, guestTotal }
  } catch (err) {
    console.error('[quoteSunbedBooking] failed', err)
    return null
  }
}
