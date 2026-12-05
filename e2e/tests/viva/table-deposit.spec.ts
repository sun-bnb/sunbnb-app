import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { VIVA_EVENT, deliverWebhook, onStubCheckout, stubPay } from '../../support/providers/viva'
import { assertSettled } from '../../support/invariants'

/**
 * viva / table-deposit — a table booked from /sites/[id]/table with a refundable deposit, paid on
 * the Viva rail: `POST /api/payment/create { kind: 'table-deposit' }` → the hosted page → the
 * return route → `/table-reservations/<id>`.
 *
 * A deposit is not a sale: NO Sunbnb fee — the provider charges exactly the deposit and the Viva
 * order carries `isvAmount 0` (viva-adapter.ts: `serviceCode === null` skips the positive-fee
 * refusal; the STUB accepts a zero ISV amount — whether real Viva does is still unconfirmed,
 * "VERIFY" in the adapter, track 024 Q2/Q3). Settled: confirmed, deposit `held`, `vso_` ref, no
 * invoice, one "Reservation confirmed at …" email.
 */

const PER_GUEST = 5
const PARTY = 2

test('guest pays a table deposit on the Viva page: held, confirmed, no fee, no invoice @critical', async ({
  page,
  context,
  pageErrors,
}) => {
  const site = await seedSite({ provider: 'viva', paid: false, label: 'Table' })
  const restaurant = await seedRestaurant({
    partner: PARTNERS.viva,
    site,
    noShowPolicy: 'deposit',
    tables: [{ capacity: 4, requiresDeposit: true, depositPerGuest: PER_GUEST }],
    alwaysOpen: true,
  })
  const anonId = await withAnonId(context)
  const email = guestEmail('viva-table')
  const deposit = PER_GUEST * PARTY
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
    new Date(Date.now() + 24 * 60 * 60 * 1000),
  )

  await page.goto(`/sites/${site.id}/table?date=${date}&partySize=${PARTY}`)
  await expect(page.getByRole('heading', { name: `Book a table at ${restaurant.name}` })).toBeVisible({
    timeout: 45_000,
  })
  const slot = page.getByRole('button', { name: /^12:00/ })
  await expect(slot).toBeVisible({ timeout: 30_000 })
  await hydrated(slot)
  await slot.click()

  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible()
  await page.getByRole('textbox', { name: /^Name/ }).fill('E2E Guest')
  await page.getByRole('textbox', { name: /^Email/ }).fill(email)
  await page.getByRole('button', { name: 'Confirm reservation', exact: true }).click()

  // The deposit step: the amount is shown before paying, and there is no Sunbnb fee on it.
  await expect(page.getByText('A refundable deposit is required to confirm your table.')).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByText(`€${deposit.toFixed(2)}`)).toBeVisible()
  await expect(page.getByText(/Sunbnb service fee/)).toHaveCount(0)
  const pending = await prisma.tableReservation.findFirstOrThrow({ where: { restaurantId: restaurant.id } })
  expect(pending.status).toBe('pending_payment')
  expect(pending.anonId).toBe(anonId)

  await page.getByRole('button', { name: 'Pay deposit now' }).click()
  const checkout = await onStubCheckout(page)
  expect(checkout.amount, 'the provider charges exactly the deposit').toBe(deposit)

  await stubPay(page)
  await expect(page).toHaveURL(new RegExp(`/table-reservations/${pending.id}`), { timeout: 45_000 })
  await expect(page.getByRole('heading', { name: 'Reservation confirmed' })).toBeVisible()

  const settled = {
    kind: 'table-deposit' as const,
    id: pending.id,
    depositAmount: deposit,
    paymentRef: checkout.paymentRef,
    providerAmount: checkout.amount,
    guestEmail: email,
    restaurantName: restaurant.name,
  }
  await assertSettled(settled)
  // A late webhook changes nothing (the confirmation is sent on the PENDING → HELD transition only).
  expect(await deliverWebhook(checkout.orderCode, VIVA_EVENT.paid, { times: 2 })).toEqual([200, 200])
  await assertSettled(settled)
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})
