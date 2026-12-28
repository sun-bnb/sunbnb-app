import prisma from '@repo/data/PrismaCient'
import { auth } from '@/app/auth'
import RentalBookingDetail from './view'
import { rentalGroupPaid } from '@/app/(app)/payment/guest-paid'

async function getRentalBooking(id: string) {
  return await prisma.rentalBooking.findUnique({
    where: { id },
    include: {
      site: { select: { id: true, name: true } },
      rentalItem: { select: { id: true, name: true, category: true } },
    },
  })
}

export default async function RentalBookingPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ [key: string]: string }>
}) {
  const { id } = await params
  const session = await auth()
  const signedIn = !!(session?.user)

  const { anonId } = await searchParams

  const booking = await getRentalBooking(id)
  if (!booking) {
    return <div className="h-screen flex items-center justify-center text-neutral-500">Booking not found</div>
  }

  // Ownership check — mirror the sunbed reservation page pattern:
  // signed-in users must own the booking via userId;
  // anonymous users must provide the matching anonId via query param.
  if (signedIn) {
    if (booking.userId !== session?.user?.id) {
      return <div className="h-screen flex items-center justify-center text-neutral-500">Booking not found</div>
    }
  } else {
    if (!anonId || booking.anonId !== anonId) {
      return <div className="h-screen flex items-center justify-center text-neutral-500">No booking found</div>
    }
  }

  // Track 035: a payment can cover several bookings (same paymentRef); the guest paid the group's
  // venue amounts + the Sunbnb fee held on its lowest-id booking.
  const group = booking.paymentRef
    ? await prisma.rentalBooking.findMany({
        where: { paymentRef: booking.paymentRef },
        select: { id: true, paymentAmount: true, totalPrice: true, guestServiceFee: true },
      })
    : [booking]
  const { venue, fee, paid } = rentalGroupPaid(group)

  return <RentalBookingDetail booking={booking} anonId={anonId} paid={{ venue, fee, paid }} />
}
