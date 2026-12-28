/**
 * What the guest actually paid (track 035). `paymentAmount` is the VENUE amount; for a guest-fee
 * payable the guest paid `paymentAmount + guestServiceFee`. A NULL fee is a legacy payable whose
 * fee came out of the venue's price, so the guest paid `paymentAmount` unchanged.
 * Pure: shared by every guest-facing "paid" label so none recomputes it differently.
 */
import { guestTotal } from '@repo/data/guest-fee'

export interface GuestPaid {
  /** The venue's price. */
  venue: number
  /** The Sunbnb service fee the guest paid on top (0 = none / legacy). */
  fee: number
  /** `venue + fee`. */
  paid: number
}

export function guestPaid(venueAmount: number | null | undefined, guestServiceFee: number | null | undefined): GuestPaid {
  const venue = venueAmount ?? 0
  const fee = guestServiceFee != null && guestServiceFee > 0 && venue > 0 ? guestServiceFee : 0
  return { venue, fee, paid: guestTotal(venue, fee) }
}

interface RentalGroupRow {
  id: string
  paymentAmount?: number | null
  totalPrice?: number | null
  guestServiceFee?: number | null
}

/**
 * A rental payment group (bookings sharing a `paymentRef`): the group's summed venue amounts plus
 * the fee, which lives on the group's lowest-id booking only.
 */
export function rentalGroupPaid(group: RentalGroupRow[]): GuestPaid {
  if (group.length === 0) return guestPaid(0, null)
  const venue = group.reduce((sum, b) => sum + (b.paymentAmount ?? b.totalPrice ?? 0), 0)
  const anchor = [...group].sort((a, b) => (a.id < b.id ? -1 : 1))[0]!
  return guestPaid(Math.round(venue * 100) / 100, anchor.guestServiceFee)
}
