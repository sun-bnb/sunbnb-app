import { expect, request as playwrightRequest } from '@playwright/test'
import { Prisma } from '@prisma/client'
import { PARTNER_APP } from '../env'
import { prisma } from '../prisma'

// Driver for the card-present collect flow (track 036 P2), over the manage floor's HTTP surface
// `POST <partner>/api/manage/rpc` `{ action, args }` — the same calls the React Native floor app
// makes. The route forwards to the server action and returns its result verbatim (a thrown error
// is normalised to `{ status: 'error', errors }`); every action verifies the access key itself.
//
// The Viva Cloud Terminal is the in-repo stub (`packages/data/src/viva/stub-client.ts`), whose
// session store lives in the PARTNER process: a sale auto-approves `VIVA_STUB_RESOLVE_AFTER_MS`
// after it was created (e2e/env/live.env), unless the amount is magic — guest total in cents
// ending in `13` declines at once, ending in `14` never resolves (pending until aborted).

export interface RpcResult {
  status: 'ok' | 'error'
  errors?: string[]
  [key: string]: unknown
}

export async function rpc<T extends RpcResult = RpcResult>(action: string, args: unknown[]): Promise<T> {
  const api = await playwrightRequest.newContext({ baseURL: PARTNER_APP, ignoreHTTPSErrors: true })
  try {
    const res = await api.post('/api/manage/rpc', { data: { action, args }, timeout: 60_000 })
    const text = await res.text()
    if (!res.ok()) throw new Error(`manage rpc ${action} answered HTTP ${res.status()}: ${text.slice(0, 300)}`)
    return JSON.parse(text) as T
  } finally {
    await api.dispose()
  }
}

/**
 * `reserveItem` without the cash flag — a CARD walk-in on one seat for today (no till entry, no
 * receipt). Since 2026-12-17, on a paid site with a price this row carries a `collectRollback`
 * marker: it exists only to be collected. A collect that fails / is declined / is cancelled /
 * closed deletes it (the seat is free again) and the recovery sweep deletes it after 3 minutes if
 * no collect ever starts. For a row that still behaves like the old "unsettled cash walk-in"
 * (failed collect -> `paid-in-cash`), pass `{ legacy: true }`: it clears the marker, the way a row
 * created before the change reads. A genuinely settled CASH walk-in is made in the browser
 * (Cash button) or with `recordCashSettlement = true`.
 */
export async function createWalkIn(
  siteId: string,
  itemId: string,
  key: string,
  opts: { legacy?: boolean } = {},
): Promise<string> {
  // reserveItem(siteId, itemId, guestName?, internalNotes?, accessKey?, until?, applyToPair?, employeeId?, recordCashSettlement?)
  const res = await rpc<RpcResult & { reservationId?: string }>('reserveItem', [siteId, itemId, null, null, key])
  expect(res, `reserveItem: ${JSON.stringify(res)}`).toMatchObject({ status: 'ok' })
  if (opts.legacy) {
    await prisma.reservation.update({ where: { id: res.reservationId! }, data: { collectRollback: Prisma.DbNull } })
  }
  return res.reservationId!
}

export interface CollectStarted extends RpcResult {
  /** The venue amount (DB prices). */
  amount?: number
  guestServiceFee?: number
  guestTotal?: number
  card?: boolean
  demo?: boolean
}

/** `collectReservationPayment(siteId, reservationId, accessKey, { method: 'card', terminalId })`. */
export function collectByCard(siteId: string, reservationId: string, key: string, terminalId: string) {
  return rpc<CollectStarted>('collectReservationPayment', [siteId, reservationId, key, { method: 'card', terminalId }])
}

export type CollectPaymentStatus = 'complete' | 'processing' | 'failed' | 'cash' | 'rolled-back'

/** `getCollectStatus(siteId, reservationId, accessKey)` — the poll the collect modal runs. */
export function getCollectStatus(siteId: string, reservationId: string, key: string) {
  return rpc<RpcResult & { paymentStatus?: CollectPaymentStatus; rolledBack?: boolean }>('getCollectStatus', [siteId, reservationId, key])
}

/** `cancelCollection(siteId, reservationId, accessKey, { terminalId })` — staff closed the modal. */
export function cancelCollection(siteId: string, reservationId: string, key: string, terminalId?: string) {
  return rpc<RpcResult & { paymentStatus?: CollectPaymentStatus }>('cancelCollection', [
    siteId,
    reservationId,
    key,
    terminalId ? { terminalId } : undefined,
  ])
}

/** `refundReservation(siteId, itemId, accessKey)` — the partner's refund of a paid booking on a seat. */
export function refundReservation(siteId: string, itemId: string, key: string) {
  return rpc('refundReservation', [siteId, itemId, key])
}

/**
 * `cancelReservation(siteId, itemId, accessKey)` — the partner cancels a paid online / QR booking
 * and frees the bed (it refunds nothing itself: `refunded` when `refundedAt` is set, else `canceled`).
 */
export function cancelReservation(siteId: string, itemId: string, key: string) {
  return rpc('cancelReservation', [siteId, itemId, key])
}

/** Poll `getCollectStatus` (as the modal does, every ~1 s) until it reports `wanted`. */
export async function pollCollect(
  siteId: string,
  reservationId: string,
  key: string,
  wanted: CollectPaymentStatus,
  timeout = 30_000,
): Promise<CollectPaymentStatus[]> {
  const seen: CollectPaymentStatus[] = []
  await expect
    .poll(
      async () => {
        const res = await getCollectStatus(siteId, reservationId, key)
        expect(res.status, `getCollectStatus: ${JSON.stringify(res)}`).toBe('ok')
        seen.push(res.paymentStatus!)
        return res.paymentStatus
      },
      { message: `the collect reaches "${wanted}" (saw: ${seen.join(', ')})`, timeout, intervals: [500, 1_000] },
    )
    .toBe(wanted)
  return seen
}

// ─── Staff "collect by QR" on an online rail (walk-in → the guest pays on their own phone) ──────
// `collectReservationPayment` / `collectRentalPayment` without `method: 'card'`: the product starts a
// normal checkout on the venue's EFFECTIVE provider and answers the hosted `checkoutUrl`; the
// staff modal then polls `getCollectStatus` / `getRentalCollectStatus`.

export interface QrCollectStarted extends RpcResult {
  /** The venue amount (DB prices). */
  amount?: number
  guestServiceFee?: number
  guestTotal?: number
  checkoutUrl?: string
  /** Rentals: the booking the poll / cancel address. */
  bookingId?: string
}

/** `collectReservationPayment(siteId, reservationId, accessKey, { method: 'qr' })`. */
export function collectByQr(siteId: string, reservationId: string, key: string) {
  return rpc<QrCollectStarted>('collectReservationPayment', [siteId, reservationId, key, { method: 'qr' }])
}

/** `createWalkInRental` (rentals are unchanged by the sunbed rollback rule) — an UNSETTLED cash walk-in rental (1 hour, 1 unit of each item, no till entry). */
export async function createWalkInRentalCash(siteId: string, rentalItemIds: string[], key: string): Promise<string[]> {
  const res = await rpc<RpcResult & { bookingIds?: string[] }>('createWalkInRental', [
    {
      siteId,
      items: rentalItemIds.map((rentalItemId) => ({ rentalItemId, quantity: 1 })),
      durationType: 'hours',
      hours: 1,
      paymentType: 'cash',
      accessKey: key,
    },
  ])
  expect(res, `createWalkInRental: ${JSON.stringify(res)}`).toMatchObject({ status: 'ok' })
  return res.bookingIds!
}

/** `collectRentalPayment(siteId, bookingIds, accessKey)` — start a QR collect for a rental group. */
export function collectRentalByQr(siteId: string, bookingIds: string[], key: string) {
  return rpc<QrCollectStarted>('collectRentalPayment', [siteId, bookingIds, key])
}

/** `getRentalCollectStatus(siteId, bookingId, accessKey)` — the poll the rental collect modal runs. */
export function getRentalCollectStatus(siteId: string, bookingId: string, key: string) {
  return rpc<RpcResult & { paymentStatus?: CollectPaymentStatus }>('getRentalCollectStatus', [siteId, bookingId, key])
}

/** `cancelRentalCollection(siteId, bookingId, accessKey)` — staff closed the rental collect modal. */
export function cancelRentalCollection(siteId: string, bookingId: string, key: string) {
  return rpc<RpcResult & { paymentStatus?: CollectPaymentStatus }>('cancelRentalCollection', [siteId, bookingId, key])
}
