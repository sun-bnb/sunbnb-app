'use server'

import { revalidatePath } from 'next/cache'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import { processConfirmedOrder } from '@repo/data/payment'
import { checkFoodOrderingAllowed } from '@repo/data/plan-gate'
import { isDemoPayment, isValidEntityId } from '@/app/api/_lib/payment-ids'
import { issueRefund } from '@/app/api/_lib/payment-provider'
import { closeOpenCheckout } from '@/app/api/_lib/open-checkout'
import { onPaymentState } from '@/app/api/_lib/payment-events'
import {
  RESERVATION_CANCELED,
  RESERVATION_COMPLETE,
  RESERVATION_PROCESSING,
  ORDER_PENDING,
  ORDER_COMPLETE,
} from '@repo/data/reservation-status'

// ─── Cancel Reservation ─────────────────────────────────────────────────────

export async function cancelReservation(reservationId: string) {
  if (!isValidEntityId(reservationId)) {
    return { status: 'error', errors: ['Invalid reservation ID'] }
  }

  const session = await auth()
  if (!session?.user) {
    return { status: 'error', errors: ['Not authenticated'] }
  }

  // Verify the authenticated user owns this reservation
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { userId: true, status: true, paymentRef: true },
  })

  if (!reservation) {
    return { status: 'error', errors: ['Reservation not found'] }
  }

  if (reservation.userId !== session.user.id) {
    return { status: 'error', errors: ['Not authorized'] }
  }

  if (reservation.status === RESERVATION_CANCELED) {
    return { status: 'ok' }
  }

  // Checkout still open (processing): close it first (track 036 M2/M4) so a late payment is
  // refunded rather than revived. Money that ALREADY arrived confirms the booking here and falls
  // through to the normal paid-cancel refund below.
  if (reservation.status === RESERVATION_PROCESSING && reservation.paymentRef) {
    const outcome = await closeOpenCheckout('reservation', [reservationId])
    if (outcome === 'unknown') {
      return { status: 'error', errors: ['Payment is still being processed — try again shortly'] }
    }
    if (outcome === 'closed') {
      // The checkout can no longer be paid: release the hold (payment_failed) like a failed payment.
      await onPaymentState(null, reservation.paymentRef, 'failed')
      revalidatePath('/reservations')
      revalidatePath(`/reservations/${reservationId}`)
      return { status: 'ok' }
    }
  }

  // Machine user.cancel (track 018): the providerRefund effect runs BEFORE the
  // status write — the interpreter decides whether a refund is needed (paid
  // state + real ref; demo refs skip) and calls the app-side handler. A refund
  // failure aborts the cancel; mid-payment (processing) cancels are reject
  // cells — the payment outcome must resolve first.
  const result = await applyTransition(reservationId, 'user.cancel', {
    refund: () => issueRefund(reservation.paymentRef!, { reservationId }),
  })
  if (result.outcome === 'effect-failed') {
    console.error(`[cancelReservation] Refund failed for ${reservationId}:`, result.error)
    return { status: 'error', errors: ['Refund failed — please contact support'] }
  }
  if (result.outcome !== 'applied') {
    return { status: 'error', errors: ['Reservation cannot be canceled in its current state'] }
  }

  // Send cancellation email (non-blocking)
  try {
    const { sendCancellationEmail } = await import('@repo/data/reservation-emails')
    sendCancellationEmail(reservationId).catch(() => {})
  } catch {}

  revalidatePath('/reservations')
  revalidatePath(`/reservations/${reservationId}`)

  return { status: 'ok' }
}

// ─── Delete Reservation ─────────────────────────────────────────────────────

export async function deleteReservation(reservationId: string) {
  if (!isValidEntityId(reservationId)) {
    return { status: 'error', errors: ['Invalid reservation ID'] }
  }

  const session = await auth()
  if (!session?.user) {
    return { status: 'error', errors: ['Not authenticated'] }
  }

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { userId: true, status: true, paymentRef: true },
  })

  if (!reservation) {
    return { status: 'ok' }  // already gone
  }

  if (reservation.userId !== session.user.id) {
    return { status: 'error', errors: ['Not authorized'] }
  }

  // Machine user.delete (track 018): only unpaid/abandoned online bookings are
  // deletable (pending / payment_failed / canceled). A paid booking must go
  // through cancelReservation (refund path); a PROCESSING one is a reject cell
  // — the in-flight payment may still land. Money history (I4) blocks deletes
  // of anything that ever produced till/invoice rows.
  const result = await applyTransition(reservationId, 'user.delete')
  if (result.outcome !== 'applied') {
    const reason =
      result.outcome === 'rejected' && result.state.pay === 'processing'
        ? 'Payment is still processing — try again shortly'
        : 'Cannot delete a paid reservation'
    return { status: 'error', errors: [reason] }
  }

  revalidatePath('/reservations')

  return { status: 'ok' }
}

// ─── Get Products ───────────────────────────────────────────────────────────

export async function getProducts(siteId: string) {
  const products = await prisma.product.findMany({
    where: { siteId, active: true },
  })
  return products
}

// ─── Create Order ───────────────────────────────────────────────────────────

/**
 * Create an order with items. Prices are always looked up from the database
 * to prevent client-side price tampering. Only productId and quantity are
 * trusted from the client.
 */
export async function createOrder(order: {
  anonId?: string
  siteId?: string
  reservationId?: string
  seatId?: string
  notes?: string
  items: { product: { id: string }, quantity: number, notes?: string }[]
}) {
  const session = await auth()

  // ── Validate basic inputs ──────────────────────────────────────────────────

  if (!order.siteId) {
    return { status: 'error', errors: ['siteId is required'] }
  }

  if (!order.items?.length) {
    return { status: 'error', errors: ['At least one item is required'] }
  }

  if (order.items.length > 50) {
    return { status: 'error', errors: ['Too many distinct items'] }
  }

  // Validate quantities are positive integers; cap total
  let totalQty = 0
  for (const item of order.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      return { status: 'error', errors: ['Invalid item quantity'] }
    }
    totalQty += item.quantity
    if (totalQty > 200) {
      return { status: 'error', errors: ['Total quantity exceeds limit'] }
    }
  }

  // ── Validate entity IDs ────────────────────────────────────────────────────

  if (!isValidEntityId(order.siteId)) {
    return { status: 'error', errors: ['Invalid site ID'] }
  }

  if (order.reservationId && !isValidEntityId(order.reservationId)) {
    return { status: 'error', errors: ['Invalid reservation ID'] }
  }

  if (order.seatId && !isValidEntityId(order.seatId)) {
    return { status: 'error', errors: ['Invalid seat ID'] }
  }

  for (const item of order.items) {
    if (!isValidEntityId(item.product.id)) {
      return { status: 'error', errors: ['Invalid product ID'] }
    }
  }

  // ── Verify site exists and has sales enabled ───────────────────────────────

  const site = await prisma.site.findUnique({
    where: { id: order.siteId },
    select: { userId: true, appSalesEnabled: true },
  })

  if (!site) {
    return { status: 'error', errors: ['Site not found'] }
  }

  if (!site.appSalesEnabled) {
    return { status: 'error', errors: ['Product ordering is not available for this site'] }
  }

  // Plan gate (CR-002 machinery): a plan or agreement without food & drink ordering is refused.
  const foodGate = await checkFoodOrderingAllowed({ siteId: order.siteId })
  if (!foodGate.allowed) {
    return { status: 'error', errors: [foodGate.message] }
  }

  // ── Determine authenticated user ──────────────────────────────────────────

  let orderUserId = session?.user?.id

  if (!orderUserId) {
    if (!order.anonId) {
      return { status: 'error', errors: ['Authentication required'] }
    }
    // For anonymous orders: use the site owner's userId to satisfy the FK constraint.
    // The anonId field identifies the actual anonymous customer.
    orderUserId = site.userId
  }

  // ── Verify reservation ownership (if provided) ────────────────────────────

  if (order.reservationId) {
    const reservation = await prisma.reservation.findUnique({
      where: { id: order.reservationId },
      select: { userId: true, anonId: true, siteId: true },
    })

    if (!reservation || reservation.siteId !== order.siteId) {
      return { status: 'error', errors: ['Reservation not found'] }
    }

    if (session?.user?.id) {
      if (reservation.userId !== session.user.id) {
        return { status: 'error', errors: ['Not authorized'] }
      }
    } else if (order.anonId && reservation.anonId !== order.anonId) {
      return { status: 'error', errors: ['Not authorized'] }
    }
  }

  // ── Look up product prices from DB (never trust client-supplied prices) ───

  const productIds = order.items.map((i) => i.product.id)
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, siteId: order.siteId, active: true },
  })

  const productMap = new Map(products.map((p) => [p.id, p]))

  for (const item of order.items) {
    const dbProduct = productMap.get(item.product.id)
    if (!dbProduct) {
      return { status: 'error', errors: ['One or more products are unavailable'] }
    }
    if (dbProduct.soldOut) {
      return { status: 'error', errors: [`${dbProduct.name} is currently sold out`] }
    }
  }

  // ── Calculate totals from DB prices ────────────────────────────────────────

  let sumPrice = 0
  let sumTotalPrice = 0

  const orderItemsData = order.items.map((item) => {
    const product = productMap.get(item.product.id)!
    const linePrice = product.price * item.quantity
    const lineTotalPrice = product.totalPrice * item.quantity

    sumPrice += linePrice
    sumTotalPrice += lineTotalPrice

    return {
      productId: product.id,
      quantity: item.quantity,
      name: product.name,
      price: linePrice,
      tax: product.tax,
      totalPrice: lineTotalPrice,
      category: product.category ?? 'food',
      notes: item.notes?.slice(0, 200) || null,
    }
  })

  const tax = sumTotalPrice - sumPrice

  // ── Create the order ──────────────────────────────────────────────────────

  const orderData: any = {
    status: ORDER_PENDING,
    price: sumPrice,
    tax,
    totalPrice: sumTotalPrice,
    paymentAmount: sumTotalPrice,
    anonId: order.anonId,
    notes: order.notes?.slice(0, 500) || null,
    orderItems: { create: orderItemsData },
    site: { connect: { id: order.siteId } },
    user: { connect: { id: orderUserId } },
  }

  if (order.reservationId) {
    orderData.reservation = { connect: { id: order.reservationId } }
  }

  if (order.seatId) {
    orderData.seat = { connect: { id: order.seatId } }
  }

  const newOrder = await prisma.order.create({ data: orderData })

  return { status: 'ok', id: newOrder.id }
}

// ─── Complete Off-Platform Order ────────────────────────────────────────────

/**
 * Complete an order without payment. Only allowed for sites using
 * off-platform billing for food orders (site.orderPaymentType or site.type === 'unpaid').
 */
export async function completeUnpaidOrder(orderId: string, anonId?: string) {
  if (!isValidEntityId(orderId)) {
    return { status: 'error', errors: ['Invalid order ID'] }
  }

  const session = await auth()

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { site: { select: { type: true, orderPaymentType: true } } },
  })

  if (!order) {
    return { status: 'error', errors: ['Order not found'] }
  }

  // Only allow for off-platform billing sites (check orderPaymentType first, fall back to type)
  if (!order.site) {
    return { status: 'error', errors: ['Order not found'] }
  }
  const effectiveOrderPaymentType = order.site.orderPaymentType ?? order.site.type
  if (effectiveOrderPaymentType === 'paid') {
    return { status: 'error', errors: ['Payment is required for this site'] }
  }

  // Verify ownership
  if (session?.user?.id) {
    if (order.userId !== session.user.id) {
      return { status: 'error', errors: ['Not authorized'] }
    }
  } else if (anonId) {
    // Anonymous: verify the anonId matches the order's anonId
    if (!order.anonId || order.anonId !== anonId) {
      return { status: 'error', errors: ['Not authorized'] }
    }
  } else {
    return { status: 'error', errors: ['Authentication required'] }
  }

  if (order.status !== ORDER_PENDING) {
    return { status: 'error', errors: ['Order is not in pending state'] }
  }

  // Set paymentRef first so the order is identifiable, then create invoices
  await prisma.order.update({
    where: { id: orderId },
    data: { paymentRef: `offplatform_${orderId}` },
  })

  try {
    // processConfirmedOrder creates PARTNER + PLATFORM invoices and sets status to 'complete'
    await processConfirmedOrder(orderId)
  } catch (error) {
    console.error('[completeUnpaidOrder] Invoice creation failed:', error)
    // Fall back to just setting complete so the order isn't stuck
    await prisma.order.update({
      where: { id: orderId },
      data: { status: ORDER_COMPLETE },
    })
  }

  revalidatePath(`/reservations/${order.reservationId}`)

  return { status: 'ok' }
}

// ─── Query Actions ──────────────────────────────────────────────────────────

export async function getOrderByPaymentRef({
  paymentRef,
}: {
  paymentRef: string
}) {
  if (paymentRef.length > 200) {
    return { status: 'error', errors: ['Invalid payment reference'] }
  }

  const session = await auth()
  if (!session?.user) {
    return { status: 'error', errors: ['Not authenticated'] }
  }

  const order = await prisma.order.findFirst({
    where: { paymentRef },
  })

  // Verify ownership
  if (order && order.userId !== session.user.id) {
    return { status: 'error', errors: ['Not authorized'] }
  }

  return { order }
}

export async function getOrders({
  reservationId,
}: {
  reservationId: string
}) {
  if (!isValidEntityId(reservationId)) {
    return { status: 'error', errors: ['Invalid reservation ID'] }
  }

  const session = await auth()
  if (!session?.user) {
    return { status: 'error', errors: ['Not authenticated'] }
  }

  // Verify the user owns the reservation before returning its orders
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: { userId: true },
  })

  if (!reservation || reservation.userId !== session.user.id) {
    return { status: 'error', errors: ['Not authorized'] }
  }

  const orders = await prisma.order.findMany({
    where: { reservationId },
    include: {
      orderItems: true,
      invoices: {
        include: { invoiceLines: true },
      },
    },
  })

  return { orders }
}