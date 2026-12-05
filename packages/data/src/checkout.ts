/**
 * Provider-neutral online checkout (track 028, packet P1b).
 *
 * GUEST-PAID FEE (track 035): `intent.amount` is the GUEST total (venue amount + Sunbnb fee),
 * `intent.applicationFee` the fee, and `intent.guestServiceFee` the snapshot `recordStarted`
 * writes with the paymentRef. The table deposit stays fee-free.
 *
 * `resolveCheckoutIntent` loads the entity and computes amount + platform commission
 * EXACTLY the way the Mollie-specific paths do (reservation-payment.ts,
 * rental-payment.ts, and the user app's order / tab / table-deposit create-payment
 * routes) — same fee context loaders, same three-tier cascade, same launch-offer
 * waiver, same `round()`. `createOnlineCheckout` then hands the intent to the
 * provider adapter and records the returned ref through the sanctioned writers.
 *
 * Mollie keeps its own paths for now; this module serves the new Stripe / Viva
 * online providers. Amounts always come from the DB (payments.md), never the client.
 *
 * Reservation status writes happen ONLY via `markReservationCheckout*` in
 * reservation-payment.ts (single-writer guard) — never inline here.
 */

import prisma from '../index'
import { capSourceKey } from './commission-cap'
import {
  loadFeeContext,
  loadTabFeeContext,
  calculateTabTotal,
  rentalCapSourceKey,
  round,
} from './payment'
import {
  cappedCommissionFor,
  commissionFor,
  feeCtxFromSite,
  feeCtxFromTab,
  markOrderCheckoutStarted,
  markTabCheckoutStarted,
} from './guest-charge'
import { guestTotal } from './guest-fee'
import {
  markReservationCheckoutStarted,
  markReservationCheckoutFailed,
} from './reservation-payment'
import { markRentalCheckoutStarted, markRentalCheckoutFailed } from './rental-payment'
import {
  ATTEMPT_OPEN,
  attachRef,
  claimAttempt,
  closeActiveAttempt,
  closeAttemptByRef,
  findActiveAttempt,
  isAttemptLive,
  rentalGroupAnchor,
  releaseAttempt,
  waitForAttempt,
  ATTEMPT_SUPERSEDED,
  STALE_CLAIM_MS,
  type AttemptKind,
  type PaymentAttempt,
} from './payment-attempt'
import { getOnlineAdapter } from './payment-providers'
import { checkCheckoutAllowed } from './plan-gate'
import {
  ProviderNotReadyError,
  ProviderNotWiredError,
  type CheckoutIntent,
  type PaymentMeta,
  type ProviderAccount,
} from './payment-providers/types'
import {
  RESERVATION_PENDING,
  RESERVATION_PAID_IN_CASH,
  RENTAL_PENDING,
  ORDER_PENDING,
  ORDER_PROCESSING,
  ORDER_PAYMENT_FAILED,
  TAB_OPEN,
  TAB_PENDING_PAYMENT,
  TAB_TERMINAL_STATUSES,
} from './reservation-status'

export type CheckoutKind = 'reservation' | 'order' | 'rental' | 'tab' | 'table-deposit'

export interface CheckoutInput {
  kind: CheckoutKind
  reservationId?: string
  orderId?: string
  rentalBookingIds?: string[]
  tabId?: string
  tableReservationId?: string
  provider: 'stripe' | 'viva'
  redirectUrl: string
  webhookUrl: string
  metadataExtra?: Record<string, unknown>
}

export type CheckoutFailure = {
  status: 'error'
  error: string
  reason:
    | 'invalid_amount'
    | 'not_found'
    | 'bad_state'
    | 'provider_not_ready'
    | 'provider_unavailable'
    | 'provider_error'
    | 'no_checkout'
    | 'plan_gated'
    /**
     * Another request holds the payment claim for this payable and did not answer within
     * BUSY_WAIT_MS (track 036 M1). Routes: 409 "Payment already in progress"; do NOT release a
     * tab claim for this reason — the in-flight request owns it.
     */
    | 'in_progress'
}

type ResolveResult =
  | { status: 'ok'; intent: CheckoutIntent; account: ProviderAccount }
  | CheckoutFailure

// `@repo/table-reservations-core` depends on `@repo/data`, so its status constants can't
// be imported here without a cycle. These mirror TABLE_RESERVATION_STATUS.PENDING_PAYMENT
// and DEPOSIT_STATUS.PENDING in packages/table-reservations-core/src/status.ts.
const TABLE_RESERVATION_PENDING_PAYMENT = 'pending_payment'
const DEPOSIT_PENDING = 'pending'

const fail = (reason: CheckoutFailure['reason'], error: string): CheckoutFailure => ({
  status: 'error',
  error,
  reason,
})

/** A fresh online payment starts from `pending`; a partner QR collect starts from a cash walk-in. */
const COLLECTABLE_RESERVATION_STATUSES: readonly string[] = [RESERVATION_PENDING, RESERVATION_PAID_IN_CASH]
const COLLECTABLE_RENTAL_STATUSES: readonly string[] = [RENTAL_PENDING, RESERVATION_PAID_IN_CASH]

interface PartnerLike {
  userId: string
  stripeConnectAccountId?: string | null
  stripeConnectChargesEnabled?: boolean
  vivaMerchantId?: string | null
  vivaSourceCode?: string | null
  vivaVerificationStatus?: string | null
}

function accountFor(partnerAccount: PartnerLike): ProviderAccount {
  return {
    partnerAccountId: partnerAccount.userId,
    stripeConnectAccountId: partnerAccount.stripeConnectAccountId ?? null,
    stripeConnectChargesEnabled: partnerAccount.stripeConnectChargesEnabled ?? false,
    vivaMerchantId: partnerAccount.vivaMerchantId ?? null,
    vivaSourceCode: partnerAccount.vivaSourceCode ?? null,
    vivaVerificationStatus: partnerAccount.vivaVerificationStatus ?? null,
  }
}

function withExtra(meta: PaymentMeta, extra?: Record<string, unknown>): PaymentMeta {
  return { ...meta, ...(extra as Partial<PaymentMeta> | undefined) }
}

export async function resolveCheckoutIntent(input: CheckoutInput): Promise<ResolveResult> {
  switch (input.kind) {
    case 'reservation': {
      if (!input.reservationId) return fail('not_found', 'Reservation not found')
      const reservation = await prisma.reservation.findUnique({
        where: { id: input.reservationId },
        include: { _count: { select: { items: true } } },
      })
      if (!reservation) return fail('not_found', 'Reservation not found')
      if (reservation.paymentRef) return fail('bad_state', 'Payment already created')
      if (!COLLECTABLE_RESERVATION_STATUSES.includes(reservation.status)) {
        return fail('bad_state', 'Reservation is not in a payable state')
      }
      const amount = reservation.paymentAmount ?? 0
      if (amount <= 0) return fail('invalid_amount', 'Invalid payment amount')

      const ctx = await loadFeeContext(reservation.siteId, 'sunbed-rental')
      if (!ctx.partnerAccount) return fail('provider_not_ready', 'Partner account not found')
      const fee = await cappedCommissionFor(
        feeCtxFromSite(ctx), reservation.siteId, 'sunbed-rental', amount, reservation.createdAt,
        capSourceKey('reservation', reservation.id),
      )
      return {
        status: 'ok',
        account: accountFor(ctx.partnerAccount),
        intent: {
          amount: guestTotal(amount, fee),
          currency: 'EUR',
          serviceCode: 'sunbed-rental',
          applicationFee: fee,
          guestServiceFee: fee,
          description: `Reservation ${reservation.id}`,
          meta: withExtra(
            { type: 'reservation', entityId: reservation.id, siteId: reservation.siteId },
            input.metadataExtra,
          ),
          partnerAccountId: ctx.partnerAccount.userId,
          createdAt: reservation.createdAt,
        },
      }
    }

    case 'rental': {
      const bookingIds = input.rentalBookingIds ?? []
      if (bookingIds.length === 0 || bookingIds.length > 20) {
        return fail('invalid_amount', 'Booking list must contain between 1 and 20 ids')
      }
      const bookings = await prisma.rentalBooking.findMany({ where: { id: { in: bookingIds } } })
      if (bookings.length !== bookingIds.length) {
        return fail('not_found', 'One or more rental bookings not found')
      }
      const first = bookings[0]!
      if (bookings.some((b) => b.siteId !== first.siteId)) {
        return fail('invalid_amount', 'All bookings must belong to the same site')
      }
      if (bookings.some((b) => b.paymentRef)) return fail('bad_state', 'Payment already created')
      if (bookings.some((b) => !COLLECTABLE_RENTAL_STATUSES.includes(b.status))) {
        return fail('bad_state', 'Rental booking is not in a payable state')
      }
      const amount = round(bookings.reduce((sum, b) => sum + (b.paymentAmount ?? 0), 0))
      if (amount <= 0) return fail('invalid_amount', 'Invalid payment amount')

      const ctx = await loadFeeContext(first.siteId, 'equipment-rental')
      if (!ctx.partnerAccount) return fail('provider_not_ready', 'Partner account not found')
      const fee = await cappedCommissionFor(
        feeCtxFromSite(ctx), first.siteId, 'equipment-rental', amount, first.createdAt,
        rentalCapSourceKey(bookings.map((b) => b.id)),
      )
      return {
        status: 'ok',
        account: accountFor(ctx.partnerAccount),
        intent: {
          amount: guestTotal(amount, fee),
          currency: 'EUR',
          serviceCode: 'equipment-rental',
          applicationFee: fee,
          guestServiceFee: fee,
          description: `Equipment rental ${first.id}`,
          meta: withExtra(
            { type: 'rental-booking', entityId: first.id, bookingIds, siteId: first.siteId },
            input.metadataExtra,
          ),
          partnerAccountId: ctx.partnerAccount.userId,
          createdAt: first.createdAt,
        },
      }
    }

    case 'order': {
      if (!input.orderId) return fail('not_found', 'Order not found')
      const order = await prisma.order.findUnique({ where: { id: input.orderId } })
      // Sunbed F&B orders are site-anchored; tab orders pay through the tab.
      if (!order || !order.siteId) return fail('not_found', 'Order not found')
      if (order.paymentRef) return fail('bad_state', 'Payment already created')
      if (order.status !== ORDER_PENDING) return fail('bad_state', 'Order is not in a payable state')
      const amount = order.paymentAmount ?? 0
      if (amount <= 0) return fail('invalid_amount', 'Invalid payment amount')

      const ctx = await loadFeeContext(order.siteId, 'food-and-beverage')
      if (!ctx.partnerAccount) return fail('provider_not_ready', 'Partner account not found')
      const fee = commissionFor(feeCtxFromSite(ctx), 'food-and-beverage', amount, order.createdAt)
      return {
        status: 'ok',
        account: accountFor(ctx.partnerAccount),
        intent: {
          amount: guestTotal(amount, fee),
          currency: 'EUR',
          serviceCode: 'food-and-beverage',
          applicationFee: fee,
          guestServiceFee: fee,
          description: `Order ${order.id}`,
          meta: withExtra({ type: 'order', entityId: order.id, siteId: order.siteId }, input.metadataExtra),
          partnerAccountId: ctx.partnerAccount.userId,
          createdAt: order.createdAt,
        },
      }
    }

    case 'tab': {
      if (!input.tabId) return fail('not_found', 'Tab not found')
      const tab = await prisma.tableTab.findUnique({
        where: { id: input.tabId },
        select: { id: true, siteId: true, restaurantId: true, createdAt: true, status: true, paymentRef: true },
      })
      if (!tab) return fail('not_found', 'Tab not found')
      if (tab.paymentRef) return fail('bad_state', 'Payment already created')
      // `open` (not yet claimed) or `pending_payment` (claimed by this payer).
      if (tab.status !== TAB_OPEN && tab.status !== TAB_PENDING_PAYMENT) {
        return fail('bad_state', 'Tab cannot be paid in its current state')
      }
      const totals = await calculateTabTotal(tab.id)
      const amount = totals.payableTotal
      if (amount <= 0) return fail('invalid_amount', 'Invalid payment amount')

      const ctx = await loadTabFeeContext(
        { siteId: tab.siteId, restaurantId: tab.restaurantId },
        'food-and-beverage',
      )
      if (!ctx.partnerAccount) return fail('provider_not_ready', 'Partner account not found')
      const fee = commissionFor(feeCtxFromTab(ctx), 'food-and-beverage', amount, tab.createdAt)
      return {
        status: 'ok',
        account: accountFor(ctx.partnerAccount),
        intent: {
          amount: guestTotal(amount, fee),
          currency: 'EUR',
          serviceCode: 'food-and-beverage',
          applicationFee: fee,
          guestServiceFee: fee,
          description: `Tab ${tab.id}`,
          meta: withExtra(
            {
              type: 'tab',
              entityId: tab.id,
              restaurantId: tab.restaurantId,
              ...(tab.siteId ? { siteId: tab.siteId } : {}),
            },
            input.metadataExtra,
          ),
          partnerAccountId: ctx.partnerAccount.userId,
          createdAt: tab.createdAt,
        },
      }
    }

    case 'table-deposit': {
      if (!input.tableReservationId) return fail('not_found', 'Reservation not found')
      const tr = await prisma.tableReservation.findUnique({
        where: { id: input.tableReservationId },
        select: {
          id: true,
          status: true,
          depositAmount: true,
          depositStatus: true,
          paymentRef: true,
          restaurantId: true,
          createdAt: true,
          restaurant: {
            select: {
              partnerAccount: {
                select: {
                  userId: true,
                  vivaMerchantId: true,
                  vivaSourceCode: true,
                  vivaVerificationStatus: true,
                  stripeConnectAccountId: true,
                  stripeConnectChargesEnabled: true,
                },
              },
            },
          },
        },
      })
      if (!tr) return fail('not_found', 'Reservation not found')
      if (tr.paymentRef) return fail('bad_state', 'Payment already created')
      if (tr.status !== TABLE_RESERVATION_PENDING_PAYMENT || tr.depositStatus !== DEPOSIT_PENDING) {
        return fail('bad_state', 'Reservation is not awaiting deposit payment')
      }
      const amount = tr.depositAmount ?? 0
      if (amount <= 0) return fail('invalid_amount', 'Invalid deposit amount')
      const partnerAccount = tr.restaurant.partnerAccount
      if (!partnerAccount) return fail('provider_not_ready', 'Partner account not found')
      return {
        status: 'ok',
        account: accountFor(partnerAccount),
        intent: {
          amount,
          currency: 'EUR',
          // A deposit is a consumer-to-partner guarantee: no platform commission at charge time.
          serviceCode: null,
          applicationFee: 0,
          description: `Deposit for table reservation ${tr.id}`,
          meta: withExtra(
            { type: 'table-deposit', entityId: tr.id, restaurantId: tr.restaurantId },
            input.metadataExtra,
          ),
          partnerAccountId: partnerAccount.userId,
          createdAt: tr.createdAt,
        },
      }
    }

    default:
      return fail('not_found', 'Unknown checkout kind')
  }
}

async function recordStarted(input: CheckoutInput, intent: CheckoutIntent, paymentRef: string) {
  switch (input.kind) {
    case 'reservation':
      return markReservationCheckoutStarted(intent.meta.entityId, paymentRef, intent.guestServiceFee)
    case 'rental':
      return markRentalCheckoutStarted(intent.meta.bookingIds ?? [], paymentRef, intent.guestServiceFee)
    case 'order':
      if (intent.guestServiceFee === undefined) {
        await prisma.order.update({
          where: { id: intent.meta.entityId },
          data: { paymentRef, status: ORDER_PROCESSING },
        })
      } else {
        await markOrderCheckoutStarted(intent.meta.entityId, paymentRef, intent.guestServiceFee)
      }
      return
    case 'tab':
      // Status stays pending_payment, as the Mollie route does.
      if (intent.guestServiceFee === undefined) {
        await prisma.tableTab.update({ where: { id: intent.meta.entityId }, data: { paymentRef } })
      } else {
        await markTabCheckoutStarted(intent.meta.entityId, paymentRef, intent.guestServiceFee)
      }
      return
    case 'table-deposit':
      await prisma.tableReservation.update({ where: { id: intent.meta.entityId }, data: { paymentRef } })
      return
  }
}

async function recordFailed(input: CheckoutInput, intent: CheckoutIntent) {
  switch (input.kind) {
    case 'reservation':
      return markReservationCheckoutFailed(intent.meta.entityId)
    case 'rental':
      return markRentalCheckoutFailed(intent.meta.bookingIds ?? [])
    case 'order':
      await prisma.order.update({
        where: { id: intent.meta.entityId },
        data: { status: ORDER_PAYMENT_FAILED },
      })
      await closeActiveAttempt('order', intent.meta.entityId)
      return
    case 'tab':
      return releaseTabClaim(intent.meta.entityId)
    case 'table-deposit':
      return // the Mollie deposit route leaves the reservation untouched on provider failure
  }
}

/** The attempt identity of a checkout input (the same key `claimAttempt` uses). */
function attemptTarget(input: CheckoutInput): { kind: AttemptKind; entityId: string; entityIds: string[] } | null {
  switch (input.kind) {
    case 'reservation':
      return input.reservationId ? { kind: 'reservation', entityId: input.reservationId, entityIds: [input.reservationId] } : null
    case 'order':
      return input.orderId ? { kind: 'order', entityId: input.orderId, entityIds: [input.orderId] } : null
    case 'tab':
      return input.tabId ? { kind: 'tab', entityId: input.tabId, entityIds: [input.tabId] } : null
    case 'table-deposit':
      return input.tableReservationId
        ? { kind: 'table-deposit', entityId: input.tableReservationId, entityIds: [input.tableReservationId] }
        : null
    case 'rental': {
      const ids = [...(input.rentalBookingIds ?? [])].sort()
      return ids.length > 0 ? { kind: 'rental-booking', entityId: rentalGroupAnchor(ids), entityIds: ids } : null
    }
  }
}

type CheckoutOk = { status: 'ok'; checkoutUrl: string; paymentRef: string }

const asCheckout = (a: PaymentAttempt): CheckoutOk | null =>
  a.status === ATTEMPT_OPEN && a.ref && a.checkoutUrl
    ? { status: 'ok', checkoutUrl: a.checkoutUrl, paymentRef: a.ref }
    : null

/**
 * We lost the claim: answer with the WINNER's checkout (same URL + ref) so a double click lands
 * on one payment. Waits for a still-`creating` winner; gives up with `in_progress`.
 */
async function answerBusy(busy: PaymentAttempt): Promise<CheckoutOk | CheckoutFailure> {
  const settled = busy.status === ATTEMPT_OPEN ? busy : await waitForAttempt(busy.id)
  const ok = settled ? asCheckout(settled) : null
  if (ok) return ok
  if (settled && settled.status !== 'creating') return fail('provider_error', 'Failed to create payment')
  return fail('in_progress', 'Payment already in progress')
}

export async function createOnlineCheckout(
  input: CheckoutInput,
): Promise<CheckoutOk | CheckoutFailure> {
  // CR-002 plan gate, BEFORE resolve (resolve reserves commission-cap headroom).
  const gate = await checkCheckoutAllowed(input)
  if (gate === 'not_found') return fail('not_found', 'Not found')
  if (!gate.allowed) return fail('plan_gated', gate.message)

  // Repeat create (double click, reload): the payable already has a live checkout — hand it back
  // instead of minting a second provider payment (track 036 M1). No attempt row (a payable that
  // pre-dates the ledger) falls through to today's behaviour.
  const target = attemptTarget(input)
  if (target) {
    const existing = await findActiveAttempt(target.kind, target.entityId)
    const same = existing ? asCheckout(existing) : null
    if (existing && same && (await isAttemptLive(existing))) return same
  }

  const resolved = await resolveCheckoutIntent(input)
  if (resolved.status === 'error') return resolved
  const { intent, account } = resolved

  if (input.provider === 'viva' && !account.vivaMerchantId) {
    return fail('provider_not_ready', 'Venue has not connected Viva')
  }
  if (input.provider === 'viva' && account.vivaVerificationStatus !== 'verified') {
    return fail('provider_not_ready', 'Venue has not finished Viva verification')
  }
  if (input.provider === 'stripe' && !(account.stripeConnectChargesEnabled && account.stripeConnectAccountId)) {
    return fail('provider_not_ready', 'Venue has not finished connecting Stripe')
  }

  // ATOMIC CLAIM before the provider is called: exactly one concurrent create mints a payment.
  const claim = target
    ? await claimAttempt({
        provider: input.provider,
        kind: target.kind,
        entityId: target.entityId,
        entityIds: target.entityIds,
        siteId: intent.meta.siteId ?? null,
        restaurantId: intent.meta.restaurantId ?? null,
        partnerAccountId: intent.partnerAccountId,
        amount: intent.amount,
        guestServiceFee: intent.guestServiceFee ?? null,
        collect: intent.meta.collect === true,
      })
    : null
  if (claim?.status === 'busy') return answerBusy(claim.attempt)
  const attemptId = claim?.attempt.id ?? null
  const release = async () => {
    if (attemptId) await releaseAttempt(attemptId).catch((e) => console.error('[checkout] attempt release failed:', e))
  }

  let created: { checkoutUrl: string; paymentRef: string }
  try {
    created = await getOnlineAdapter(input.provider).createCheckout(
      intent,
      { redirectUrl: input.redirectUrl, webhookUrl: input.webhookUrl },
      account,
    )
  } catch (err) {
    await release()
    if (err instanceof ProviderNotReadyError) {
      return fail('provider_not_ready', err.message)
    }
    if (err instanceof ProviderNotWiredError) {
      return fail('provider_unavailable', err.message)
    }
    console.error('[checkout] provider create failed:', err)
    await recordFailed(input, intent)
    return fail('provider_error', 'Failed to create payment')
  }

  if (!created.checkoutUrl || !created.paymentRef) {
    console.error('[checkout] provider returned no checkout url/ref')
    if (attemptId && created.paymentRef) {
      // A payment WAS minted: keep its ref on the (closed) attempt so it stays findable.
      await attachRef(attemptId, created.paymentRef, { checkoutUrl: created.checkoutUrl || null }).catch(() => undefined)
    }
    await release()
    return fail('no_checkout', 'Failed to get checkout URL')
  }

  // Ref goes on the ATTEMPT first: if recording it on the payable throws (or the process dies)
  // the provider payment is still findable by ref (G5).
  if (attemptId) await attachRef(attemptId, created.paymentRef, { checkoutUrl: created.checkoutUrl })
  try {
    await recordStarted(input, intent, created.paymentRef)
  } catch (err) {
    // The payable never learned the ref, so nobody was handed this checkout: retire the attempt
    // (ref kept) and, for a tab, un-claim it so the party can pay again instead of wedging.
    if (attemptId) await closeAttemptByRef(created.paymentRef, ATTEMPT_SUPERSEDED).catch(() => undefined)
    if (input.kind === 'tab' && input.tabId) await releaseTabClaim(input.tabId).catch(() => undefined)
    throw err
  }
  return { status: 'ok', checkoutUrl: created.checkoutUrl, paymentRef: created.paymentRef }
}

/**
 * Atomically claim a dine-in tab for payment (TAB_OPEN → TAB_PENDING_PAYMENT). Blocks
 * concurrent second payers and freezes ordering so the total cannot drift. Ported from the
 * user app's tab-payment Mollie route, which keeps its inline copy.
 */
export async function claimTabForPayment(
  tabId: string,
): Promise<'claimed' | 'in_progress' | 'closed' | 'not_found' | 'invalid'> {
  const claim = await prisma.tableTab.updateMany({
    where: { id: tabId, status: TAB_OPEN },
    data: { status: TAB_PENDING_PAYMENT },
  })
  if (claim.count > 0) return 'claimed'

  const tab = await prisma.tableTab.findUnique({
    where: { id: tabId },
    select: { id: true, status: true, paymentRef: true, updatedAt: true },
  })
  if (!tab) return 'not_found'
  if (tab.status === TAB_PENDING_PAYMENT) {
    // A claim whose payer crashed before the ref was recorded (G5) is not "in progress": without
    // this the tab stays pending_payment / null ref forever (reconcile and polling need a ref).
    if (!tab.paymentRef && (await isDeadTabClaim(tab))) {
      await releaseTabClaim(tabId)
      const retry = await prisma.tableTab.updateMany({
        where: { id: tabId, status: TAB_OPEN },
        data: { status: TAB_PENDING_PAYMENT },
      })
      if (retry.count > 0) return 'claimed'
    }
    return 'in_progress'
  }
  if ((TAB_TERMINAL_STATUSES as readonly string[]).includes(tab.status)) return 'closed'
  return 'invalid'
}

/**
 * `pending_payment` with no ref is dead when its attempt is a stale `creating` claim, or an
 * `open` one the tab never recorded (past RECORD_GRACE_MS), or — for a claim that never reached
 * `claimAttempt` — when the tab itself has been untouched for STALE_CLAIM_MS.
 */
async function isDeadTabClaim(tab: { id: string; updatedAt: Date }): Promise<boolean> {
  const now = new Date()
  const attempt = await findActiveAttempt('tab', tab.id)
  if (!attempt) return now.getTime() - tab.updatedAt.getTime() > STALE_CLAIM_MS
  return !(await isAttemptLive(attempt, now))
}

/** Revert a claim after a failure so the tab never wedges in pending_payment. */
export async function releaseTabClaim(tabId: string): Promise<void> {
  const res = await prisma.tableTab.updateMany({
    where: { id: tabId, status: TAB_PENDING_PAYMENT },
    data: { status: TAB_OPEN, paymentRef: null, guestServiceFee: null },
  })
  // The attempt that belonged to the released claim is dead with it.
  if (res.count > 0) await closeActiveAttempt('tab', tabId)
}
