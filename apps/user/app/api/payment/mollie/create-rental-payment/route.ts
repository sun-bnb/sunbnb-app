/**
 * POST /api/payment/mollie/create-rental-payment
 *
 * Creates a Mollie payment for one or more rental bookings.
 *
 * Same Mollie for Platforms flow as sunbed reservations:
 * 1. Validate & authenticate request
 * 2. Look up partner's Mollie credentials
 * 3. createRentalBookingMolliePayment charges guestTotal (venue + Sunbnb service fee) with
 *    applicationFee = fee, and stores paymentRef + guestServiceFee on the group
 */

import prisma from '@repo/data/PrismaCient'
import { checkChargeAllowed } from '@repo/data/plan-gate'
import { createRentalBookingMolliePayment } from '@repo/data/rental-payment'
import { RENTAL_PENDING } from '@repo/data/reservation-status'
import { NextRequest } from 'next/server'
import { getRequestIdentity, verifyOwnership } from '@/app/api/_lib/auth'
import { isValidEntityId } from '@/app/api/_lib/payment-ids'

export async function POST(request: NextRequest) {
  const body = await request.json()
  const { rentalBookingIds, anonId: bodyAnonId, redirectUrl } = body

  if (!rentalBookingIds || !Array.isArray(rentalBookingIds) || rentalBookingIds.length === 0) {
    return Response.json({ error: 'rentalBookingIds is required' }, { status: 400 })
  }

  if (rentalBookingIds.length > 20) {
    return Response.json({ error: 'Too many booking IDs' }, { status: 400 })
  }

  for (const id of rentalBookingIds) {
    if (!isValidEntityId(id)) {
      return Response.json({ error: 'Invalid booking ID format' }, { status: 400 })
    }
  }

  if (!redirectUrl) {
    return Response.json({ error: 'redirectUrl is required' }, { status: 400 })
  }

  // Validate redirectUrl — must be on our own domain
  const allowedOrigin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || ''
  try {
    const parsed = new URL(redirectUrl)
    const expected = new URL(allowedOrigin)
    if (parsed.origin !== expected.origin) {
      return Response.json({ error: 'Invalid redirectUrl' }, { status: 400 })
    }
  } catch {
    return Response.json({ error: 'Invalid redirectUrl' }, { status: 400 })
  }

  // Authenticate: session user or anonymous user
  const identity = await getRequestIdentity(request, bodyAnonId)
  if (!identity) {
    return Response.json({ error: 'Authentication required' }, { status: 401 })
  }

  // Look up all bookings and validate
  const bookings = await prisma.rentalBooking.findMany({
    where: { id: { in: rentalBookingIds } },
  })

  if (bookings.length !== rentalBookingIds.length) {
    return Response.json({ error: 'Some bookings not found' }, { status: 404 })
  }

  // Verify ownership — all bookings must belong to the requesting user.
  // Uses verifyOwnership so anon users are verified via anonId (not skipped).
  for (const booking of bookings) {
    if (!verifyOwnership(identity, booking)) {
      return Response.json({ error: 'Not authorized' }, { status: 403 })
    }
  }

  // Verify all bookings are for the same site and are in pending state
  const siteIds = new Set(bookings.map(b => b.siteId))
  if (siteIds.size > 1) {
    return Response.json({ error: 'All bookings must be for the same site' }, { status: 400 })
  }

  if (bookings.some(b => b.paymentRef)) {
    return Response.json({ error: 'Payment already created for some bookings' }, { status: 400 })
  }

  if (bookings.some(b => b.status !== RENTAL_PENDING)) {
    return Response.json({ error: 'Some bookings are not in pending state' }, { status: 400 })
  }

  // Plan gate (CR-002 machinery): a plan or agreement without online payments is refused.
  const gate = await checkChargeAllowed('rental', { siteId: bookings[0]!.siteId })
  if (!gate.allowed) {
    return Response.json({ error: gate.message }, { status: 403 })
  }

  // Amount, guest service fee (track 035), profile resolution, Mollie create and the
  // paymentRef/status/guestServiceFee write all live in the shared @repo/data helper.
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL
    || `${request.headers.get('x-forwarded-proto') || 'https'}://${request.headers.get('x-forwarded-host') || request.headers.get('host') || 'localhost:3002'}`
  const webhookUrl = new URL('/api/webhooks/mollie', baseUrl).toString()

  const result = await createRentalBookingMolliePayment(rentalBookingIds, { redirectUrl, webhookUrl })

  if (result.status === 'error') {
    const statusByReason: Record<string, number> = {
      invalid_amount: 400,
      no_mollie: 400,
      token: 401,
      no_profile: 400,
      provider_422: 422,
      provider_error: 500,
      no_checkout: 500,
      in_progress: 409, // another request holds the checkout claim (track 036 M1)
    }
    return Response.json({ error: result.error }, { status: statusByReason[result.reason] ?? 500 })
  }

  return Response.json({
    checkoutUrl: result.checkoutUrl,
    paymentId: result.paymentId,
  })
}
