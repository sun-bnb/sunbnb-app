/**
 * Staff "collect by QR" on every ONLINE rail (track 028 parity): a cash walk-in is upgraded to a
 * guest-paid online checkout on the venue's EFFECTIVE provider (`Site.paymentProvider`, null =
 * legacy -> mollie), for a sunbed reservation or a rental group.
 *
 * The caller never needs to know the provider:
 *   - `createCollectCheckout` picks the rail. Mollie goes through its dedicated creators (they own
 *     the Mollie-only profile / applicationFee fallback), Stripe / Viva through `createOnlineCheckout`.
 *     Both claim a `PaymentAttempt` BEFORE the provider call (`collect: true` recorded on it), write
 *     the ref on the attempt before the payable, snapshot the guest fee, and read the amount from
 *     the DB.
 *   - Only Mollie takes a per-payment webhook URL; pass `webhookUrl` OR `consumerAppUrl` and it is
 *     ignored on every other rail. Stripe / Viva events arrive on their own webhooks.
 *
 * Rentals: `startRentalCollect` / `reverifyCollectingRentalGroup` / `abandonRentalCollect` own the
 * "revert the WHOLE group to paid-in-cash, bound to the ref" rule the partner action used to
 * hand-roll. A late outcome of an OLD attempt can never wipe a NEWER one: every revert is a
 * compare-and-set on the group's current `paymentRef` + `processing`.
 *
 * Sunbed reservations keep going through the state machine (`collect.start` / `collect.abandon` /
 * `pay.fail`); `reservation-machine-apply.ts` calls `createCollectCheckout` for its QR leg.
 *
 * SERVER-ONLY.
 */
import { randomUUID } from 'node:crypto'
import prisma from '../index'
import { createOnlineCheckout } from './checkout'
import { createReservationMolliePayment } from './reservation-payment'
import {
  createRentalBookingMolliePayment,
  markRentalCheckoutStarted,
  reverifyAndFinalizeRentalBooking,
} from './rental-payment'
import { closeProviderCheckout } from './payment-provider-state'
import { ATTEMPT_ABANDONED, ATTEMPT_FAILED, closeAttemptByRef } from './payment-attempt'
import { guestChargeForRental } from './guest-charge'
import { guestTotal } from './guest-fee'
import { round } from './payment-math'
import {
  RENTAL_COMPLETE,
  RENTAL_PAYMENT_FAILED,
  RENTAL_PROCESSING,
  RESERVATION_PAID_IN_CASH,
} from './reservation-status'

export type CollectProvider = 'mollie' | 'stripe' | 'viva'

/** The rail a QR collect at this site pays on. A null / unknown `paymentProvider` is legacy -> Mollie. */
export async function collectProviderForSite(siteId: string): Promise<CollectProvider> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { paymentProvider: true } })
  const p = site?.paymentProvider
  return p === 'stripe' || p === 'viva' ? p : 'mollie'
}

export type CollectTarget =
  | { kind: 'reservation'; reservationId: string }
  | { kind: 'rental'; bookingIds: string[] }

export interface CollectUrls {
  /** Where the payer lands after checkout (the consumer app's /payment/complete…). */
  redirectUrl: string
  /** Mollie only: the consumer app's `/api/webhooks/mollie` URL. Ignored on every other rail. */
  webhookUrl?: string
  /** Alternative to `webhookUrl`: the consumer app origin; the Mollie webhook URL is derived from it. */
  consumerAppUrl?: string
}

export type CollectCheckoutResult =
  | { status: 'ok'; provider: CollectProvider; checkoutUrl: string; paymentRef: string }
  | {
      status: 'error'
      error: string
      /**
       * `in_progress`: another request owns the live payment - leave the payable's state ALONE.
       * `not_configured`: nothing was called or written (e.g. Mollie without a webhook URL).
       * `failed`: the provider / readiness / plan check refused; the caller reverts to cash.
       */
      reason: 'in_progress' | 'not_configured' | 'failed'
      provider: CollectProvider
    }

function mollieWebhook(urls: CollectUrls): string | null {
  if (urls.webhookUrl) return urls.webhookUrl
  if (urls.consumerAppUrl) return new URL('/api/webhooks/mollie', urls.consumerAppUrl).toString()
  return null
}

/**
 * Create the guest checkout for a collect on the site's effective provider. The payable must be an
 * unsettled cash walk-in (`paid-in-cash`) with its `paymentAmount` already persisted.
 */
export async function createCollectCheckout(
  siteId: string,
  target: CollectTarget,
  urls: CollectUrls,
): Promise<CollectCheckoutResult> {
  const provider = await collectProviderForSite(siteId)
  const fail = (reason: 'in_progress' | 'not_configured' | 'failed', error: string): CollectCheckoutResult => ({
    status: 'error', error, reason, provider,
  })

  if (provider === 'mollie') {
    const webhookUrl = mollieWebhook(urls)
    if (!webhookUrl) return fail('not_configured', 'redirect/webhook URL not configured')
    const opts = { redirectUrl: urls.redirectUrl, webhookUrl, metadataExtra: { collect: true } }
    const created =
      target.kind === 'reservation'
        ? await createReservationMolliePayment(target.reservationId, opts)
        : await createRentalBookingMolliePayment(target.bookingIds, opts)
    if (created.status === 'ok') {
      return { status: 'ok', provider, checkoutUrl: created.checkoutUrl, paymentRef: created.paymentId }
    }
    return fail(created.reason === 'in_progress' ? 'in_progress' : 'failed', created.error ?? 'payment creation failed')
  }

  const created = await createOnlineCheckout({
    kind: target.kind,
    ...(target.kind === 'reservation' ? { reservationId: target.reservationId } : { rentalBookingIds: target.bookingIds }),
    provider,
    redirectUrl: urls.redirectUrl,
    webhookUrl: urls.webhookUrl ?? '', // unused off Mollie
    metadataExtra: { collect: true },
  })
  if (created.status === 'ok') {
    return { status: 'ok', provider, checkoutUrl: created.checkoutUrl, paymentRef: created.paymentRef }
  }
  return fail(created.reason === 'in_progress' ? 'in_progress' : 'failed', created.error)
}

// ─── Rentals ────────────────────────────────────────────────────────────────

export interface StartRentalCollectInput {
  /** The manage page's site: every booking must belong to it (ownership is the caller's job). */
  siteId: string
  bookingIds: string[]
  /** The guest redirect, built from the `anonId` capability minted here. Required unless `demo`. */
  buildRedirectUrl?: (anonId: string) => string
  /** Mollie only; see `CollectUrls`. */
  webhookUrl?: string
  consumerAppUrl?: string
  /** Demo mode: a shared `pi_demo_` ref, no provider (still snapshots the guest fee). */
  demo?: boolean
}

export type StartRentalCollectResult =
  | {
      status: 'ok'
      /** The VENUE amount (sum of the bookings' `paymentAmount`); the guest pays `guestTotal`. */
      amount: number
      guestServiceFee: number
      guestTotal: number
      /** The booking the manage modal polls (`bookingIds[0]`). */
      bookingId: string
      paymentRef: string
      provider: CollectProvider | 'demo'
      checkoutUrl?: string
      demo?: true
    }
  | {
      status: 'error'
      error: string
      reason: 'not_found' | 'wrong_site' | 'bad_state' | 'invalid_amount' | 'not_configured' | 'in_progress' | 'failed'
    }

/**
 * Start a rental-group collect. Provider-neutral, one entry. A failure (anything but
 * `in_progress`, which leaves the live payment alone) REVERTS the whole group to the unsettled cash
 * walk-in - never `payment_failed`, never a stranded item.
 */
export async function startRentalCollect(input: StartRentalCollectInput): Promise<StartRentalCollectResult> {
  const bookingIds = [...new Set(input.bookingIds)]
  const err = (reason: Extract<StartRentalCollectResult, { status: 'error' }>['reason'], error: string): StartRentalCollectResult =>
    ({ status: 'error', error, reason })
  if (bookingIds.length === 0) return err('not_found', 'No rental bookings specified')

  const bookings = await prisma.rentalBooking.findMany({
    where: { id: { in: bookingIds } },
    select: { id: true, siteId: true, status: true, paymentAmount: true, paymentRef: true, anonId: true },
  })
  if (bookings.length !== bookingIds.length) return err('not_found', 'One or more rental bookings not found')
  if (bookings.some((b) => b.siteId !== input.siteId)) return err('wrong_site', 'Rental booking does not belong to this site')
  // Only an un-collected cash walk-in is collectible (never a processing / complete / free one).
  if (bookings.some((b) => b.status !== RESERVATION_PAID_IN_CASH || b.paymentRef)) {
    return err('bad_state', 'Payment can only be collected for a cash walk-in rental')
  }
  const amount = round(bookings.reduce((sum, b) => sum + (b.paymentAmount ?? 0), 0))
  if (amount <= 0) return err('invalid_amount', 'Invalid payment amount')

  // anonId capability so the renter can open the receipt; reuse one already on the group.
  const anonId = bookings.find((b) => b.anonId)?.anonId ?? randomUUID()
  await prisma.rentalBooking.updateMany({ where: { id: { in: bookingIds }, anonId: null }, data: { anonId } })
  const primary = bookingIds[0]!

  if (input.demo) {
    // Same guest-fee snapshot as a real rail, on the group's lowest-id booking only.
    const charge = await guestChargeForRental(bookingIds)
    const paymentRef = `pi_demo_${Date.now()}`
    await markRentalCheckoutStarted(bookingIds, paymentRef, charge.fee)
    return {
      status: 'ok', amount, guestServiceFee: charge.fee, guestTotal: charge.guestTotal,
      bookingId: primary, paymentRef, provider: 'demo', demo: true,
    }
  }

  if (!input.buildRedirectUrl) return err('not_configured', 'Online payments are not configured (CONSUMER_APP_URL)')
  const created = await createCollectCheckout(
    input.siteId,
    { kind: 'rental', bookingIds },
    { redirectUrl: input.buildRedirectUrl(anonId), webhookUrl: input.webhookUrl, consumerAppUrl: input.consumerAppUrl },
  )
  if (created.status === 'error') {
    if (created.reason === 'failed') {
      // The creators mark the group `payment_failed` on a provider error: back to cash. CAS on the
      // failed status so a group that moved on (or never changed) is not touched.
      await prisma.rentalBooking.updateMany({
        where: { id: { in: bookingIds }, status: RENTAL_PAYMENT_FAILED },
        data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
      })
    }
    return err(created.reason, created.error || 'Payment could not be created')
  }

  const snap = await prisma.rentalBooking.findMany({ where: { id: { in: bookingIds } }, select: { guestServiceFee: true } })
  const fee = round(snap.reduce((sum, b) => sum + (b.guestServiceFee ?? 0), 0))
  return {
    status: 'ok', amount, guestServiceFee: fee, guestTotal: guestTotal(amount, fee),
    bookingId: primary, paymentRef: created.paymentRef, provider: created.provider, checkoutUrl: created.checkoutUrl,
  }
}

export type CollectSettleOutcome = 'complete' | 'reverted' | 'pending' | 'changed'

/**
 * Revert a rental group to the unsettled cash walk-in, BOUND to `ref` and to `processing`: only
 * the payment that is still the group's current, unconfirmed one is undone. Closes that ref's attempt.
 */
async function revertGroupToCash(ref: string, attemptAs: typeof ATTEMPT_FAILED | typeof ATTEMPT_ABANDONED): Promise<boolean> {
  const res = await prisma.rentalBooking.updateMany({
    where: { paymentRef: ref, status: RENTAL_PROCESSING },
    data: { status: RESERVATION_PAID_IN_CASH, paymentRef: null, guestServiceFee: null },
  })
  await closeAttemptByRef(ref, attemptAs)
  return res.count > 0
}

/**
 * The staff poll / sweep for a rental collect (the rental twin of the partner's
 * `reverifyCollectingReservation`): re-verify with the provider behind the ref's prefix.
 *   paid      -> idempotent confirm + invoices -> `complete`
 *   failed    -> the whole group back to unsettled cash, bound to `ref` -> `reverted`
 *   undecided -> nothing written -> `pending`
 *   the group no longer holds `ref` / concurrent change -> `changed` (re-read; not an error)
 */
export async function reverifyCollectingRentalGroup(bookingId: string, ref: string): Promise<CollectSettleOutcome> {
  const current = await prisma.rentalBooking.findUnique({ where: { id: bookingId }, select: { paymentRef: true } })
  if (!current || current.paymentRef !== ref) return 'changed'
  const fin = await reverifyAndFinalizeRentalBooking(bookingId)
  if (fin.settled === 'complete') return 'complete'
  if (fin.settled === 'failed') return (await revertGroupToCash(ref, ATTEMPT_FAILED)) ? 'reverted' : 'changed'
  return 'pending'
}

export type AbandonRentalCollectResult =
  | { status: 'ok'; paymentStatus: 'complete' | 'cash' }
  | { status: 'error'; error: string }

/**
 * Operator closed the QR. Re-verifies once (a payment that landed is finalised -> `complete`),
 * otherwise closes the provider checkout (Mollie: cancel; Stripe: expire the Checkout Session) and
 * reverts the whole group to unsettled cash. A close that errors still reverts (the ref is cleared,
 * so a payment that sneaks through is refunded in full by `confirmPaidByRef`). Idempotent: a group
 * that is not mid-collection is a no-op.
 */
export async function abandonRentalCollect(bookingId: string): Promise<AbandonRentalCollectResult> {
  const b = await prisma.rentalBooking.findUnique({
    where: { id: bookingId },
    select: { status: true, paymentRef: true, site: { select: { userId: true } } },
  })
  if (!b) return { status: 'error', error: 'Rental booking not found' }
  if (b.status !== RENTAL_PROCESSING) {
    return { status: 'ok', paymentStatus: b.status === RENTAL_COMPLETE ? 'complete' : 'cash' }
  }
  const ref = b.paymentRef
  if (!ref) {
    await prisma.rentalBooking.updateMany({
      where: { id: bookingId, status: RENTAL_PROCESSING, paymentRef: null },
      data: { status: RESERVATION_PAID_IN_CASH, guestServiceFee: null },
    })
    return { status: 'ok', paymentStatus: 'cash' }
  }

  if ((await reverifyAndFinalizeRentalBooking(bookingId)).settled === 'complete') {
    return { status: 'ok', paymentStatus: 'complete' }
  }
  const closed = await closeProviderCheckout(ref, b.site.userId)
  if (closed === 'paid' && (await reverifyAndFinalizeRentalBooking(bookingId)).settled === 'complete') {
    return { status: 'ok', paymentStatus: 'complete' }
  }
  if (!(await revertGroupToCash(ref, ATTEMPT_ABANDONED))) {
    // Someone else moved the group first (confirmed by a webhook, or reverted): report what it is now.
    const now = await prisma.rentalBooking.findUnique({ where: { id: bookingId }, select: { status: true } })
    return { status: 'ok', paymentStatus: now?.status === RENTAL_COMPLETE ? 'complete' : 'cash' }
  }
  return { status: 'ok', paymentStatus: 'cash' }
}
