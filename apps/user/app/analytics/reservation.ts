/**
 * Maps a reservation as the UI holds it to funnel input. The amount is the server-set
 * `paymentAmount` plus the guest fee, i.e. the total the payment screen already displays - never recomputed here.
 */
import type { Reservation } from '@/app/(app)/sites/types'
import type { FunnelInput } from './funnel'
import { guestPaid } from '@/app/(app)/payment/guest-paid'

export function reservationFunnelInput(reservation: Pick<Reservation, 'site' | 'paymentAmount' | 'guestServiceFee' | 'items'>): FunnelInput | null {
  if (!reservation.site?.id) return null
  return {
    kind: 'sunbed',
    siteId: reservation.site.id,
    siteName: reservation.site.name,
    value: guestPaid(reservation.paymentAmount, reservation.guestServiceFee).paid,
    quantity: reservation.items?.length || undefined,
  }
}
