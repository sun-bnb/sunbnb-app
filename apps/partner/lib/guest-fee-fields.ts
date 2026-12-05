/**
 * Guest-fee fields of a collect result (track 035). `amount` stays the VENUE amount; staff
 * card/QR screens show `guestTotal` plus a "Sunbnb service fee" line. Absent for a legacy or
 * fee-free payable. Pure (kept out of the 'use server' actions file, which may only export async fns).
 */
export function guestFeeFields(data: Record<string, unknown>): {
  guestTotal?: number
  guestServiceFee?: number
} {
  const fee = data.guestServiceFee
  const total = data.guestTotal
  if (typeof fee !== 'number' || typeof total !== 'number' || fee <= 0) return {}
  return { guestTotal: total, guestServiceFee: fee }
}
