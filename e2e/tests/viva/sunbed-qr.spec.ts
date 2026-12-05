import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { prisma } from '../../support/prisma'
import { seedSeats, seedSite } from '../../support/seed'
import { expectPaidTicket, reservationOfSite } from '../../support/booking'
import { expectSeatPageReady } from '../../support/pos'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubPay } from '../../support/providers/viva'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * viva / sunbed-qr — the canonical seat QR `/q/[site]/[unit]` (the card on a lounger) on the Viva
 * rail: RESERVE → the in-page pay panel (venue price + fee + total) → "Pay now" → the hosted
 * page → the return route → `/payment/complete` → the ticket.
 *
 * A POS booking has no email step: no guest address, so no confirmation email. Seed facts as in
 * demo/sunbed-qr.spec.ts (`Site.code`, a `SunbedGroup` with parcel / row / seq).
 */

const PRICE = 10
const FEE = 0.49

test('seat QR /q/[site]/[unit] books the unit and pays on the Viva page @critical', async ({ page, context }) => {
  const site = await seedSite({ provider: 'viva', paid: true, price: PRICE, fee: FEE, code: true })
  const seats = await seedSeats(site, 1, { unit: true })
  const anonId = await withAnonId(context)

  await page.goto(`/q/${site.code}/1-1-1`)
  await expectSeatPageReady(page)
  await page.getByRole('button', { name: 'RESERVE', exact: true }).click()

  // The pay panel shows the fee and the total BEFORE the guest leaves for the provider.
  const payNow = page.getByRole('button', { name: 'Pay now' })
  await expect(payNow).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(`Sunbnb service fee: ${FEE.toFixed(2)} €`)).toBeVisible()
  await expect(page.getByText(`Total: ${(PRICE + FEE).toFixed(2)} €`)).toBeVisible()
  await payNow.click()

  const checkout = await onStubCheckout(page)
  expect(checkout.amount, 'the provider charges venue price + fee').toBe(PRICE + FEE)
  const reservation = await reservationOfSite(site.id)
  expect(reservation.anonId, 'owned by the anonymous guest').toBe(anonId)
  expect(reservation.paymentRef).toBe(checkout.paymentRef)
  expect(reservation.guestEmail, 'a POS booking has no guest address').toBeNull()

  await stubPay(page)
  await expectPaidTicket(page, site, reservation.id, PRICE)

  const settled = {
    kind: 'reservation' as const,
    id: reservation.id,
    paid: { venueAmount: PRICE, fee: FEE, paymentRef: checkout.paymentRef, providerAmount: checkout.amount },
    guestEmail: null,
    seatIds: seats.map((s) => s.id),
  }
  await assertSettled(settled)
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid)).toEqual([200])
  await assertSettled(settled)
  await assertNoOrphans(site.id)
  expect(await prisma.invoice.count({ where: { reservationId: reservation.id } }), 'PARTNER + GUEST, nothing more').toBe(2)
})
