'use client'

import { useSession } from 'next-auth/react'
import { useRouter } from 'next/navigation'
import { InventoryItem, SiteProps } from '@/app/(app)/sites/types'
import ReservationView from './Reservation'
import { findAnonReservation, findUserReservation } from '../../actions'


export default function PosView({ items, site, availableItemIds, apiKey }: {
  items: InventoryItem[],
  site: SiteProps,
  /** Seats the canonical availability service reports free for the venue's today. */
  availableItemIds: string[],
  apiKey: string
}) {

  const router = useRouter()

  const { data: session, status } = useSession()

  const anonId = localStorage.getItem('sunbnb-anonId')

  if (session?.user?.id) {
    findUserReservation(session?.user?.id, items[0]!.id)
      .then((reservation) => {
        if (reservation) {
          router.push(`/reservations/${reservation.id}`)
        }
      })
  } else if (anonId) {
    findAnonReservation(anonId, items[0]!.id)
      .then((reservation) => {
        if (reservation) {
          router.push(`/reservations/${reservation.id}?anonId=${anonId}`)
        }
      })
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  // const endOfDay = new Date();
  // endOfDay.setHours(23, 59, 59, 999);

  let availabilityFrom = startOfDay.toISOString()
  let availabilityTo = startOfDay.toISOString() // The time is adjusted in the server action

  return (
    <div>
      <div>
        <div>
          <ReservationView
            apiKey={apiKey}
            items={items}
            site={site}
            availableItemIds={availableItemIds}
            dateRange={{ from: availabilityFrom, to: availabilityTo }}
          />
        </div>
      </div>
    </div>
  )

}