import { unstable_cache } from 'next/cache'
import prisma from '@repo/data/PrismaCient'
import { qualifyingBookingsWhere } from '@/app/(app)/sites/booking-badge'

/**
 * Qualifying bookings for a venue (definition: `qualifyingBookingsWhere`). `Reservation` grows
 * forever and its only index is (site_id, from, to): this count uses the site_id prefix, then
 * filters the venue's rows — fine per venue, but not free, so it is cached per site for an hour
 * (the figure is shown rounded down to a step; staleness cannot inflate it meaningfully).
 */
export const countSiteBookings = unstable_cache(
  async (siteId: string) => prisma.reservation.count({ where: qualifyingBookingsWhere(siteId) }),
  ['site-booking-count'],
  { revalidate: 3600 }
)
