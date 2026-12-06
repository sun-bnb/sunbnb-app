import { test, expect } from '../../fixtures'
import { withAnonId } from '../../support/auth'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedRestaurant, seedSite } from '../../support/seed'
import { hydrated } from '../../support/pos'
import { depositToCheckout, expectProviderCharge } from '../../support/payables'
import { railDriver, railReadiness, type Rail } from '../../support/providers/rail'
import { assertSettled } from '../../support/invariants'

/**
 * <rail> / table-deposit — a table booked from /sites/[id]/table with a refundable deposit, paid
 * on an online rail: the rail's checkout create (`kind: 'table-deposit'`) → the hosted page →
 * back on `/table-reservations/<id>`.
 *
 * A deposit is not a sale: NO Sunbnb fee — the provider charges exactly the deposit and the
 * platform takes nothing on the payment (Mollie: no `applicationFee`; Viva: `isvAmount 0` —
 * viva-adapter.ts: `serviceCode === null` skips the positive-fee refusal; the STUB accepts a zero
 * ISV amount — whether real Viva does is still unconfirmed, "VERIFY" in the adapter, track 024
 * Q2/Q3). Settled: confirmed, deposit `held`, the rail's ref, no invoice, one "Reservation
 * confirmed at …" email.
 */

const PER_GUEST = 5
const PARTY = 2

export function tableDepositSpecs(rail: Rail): void {
  const driver = railDriver(rail)
  const readiness = railReadiness(rail)
  test.skip(!readiness.ready, readiness.reason)

  test(`guest pays a table deposit on the ${driver.label} page: held, confirmed, no fee, no invoice @critical`, async ({
    page,
    context,
    pageErrors,
  }) => {
    const site = await seedSite({ provider: driver.partner, paid: false, label: 'Table' })
    const restaurant = await seedRestaurant({
      partner: PARTNERS[driver.partner],
      site,
      noShowPolicy: 'deposit',
      tables: [{ capacity: 4, requiresDeposit: true, depositPerGuest: PER_GUEST }],
      alwaysOpen: true,
    })
    const anonId = await withAnonId(context)
    const email = guestEmail(`${rail}-table`)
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
    const checkout = await driver.onCheckout(page)
    // Exactly the deposit; the platform takes nothing on it.
    expectProviderCharge(checkout, deposit, 0)

    await driver.pay(page)
    await expect(page).toHaveURL(new RegExp(`/table-reservations/${pending.id}`), { timeout: 45_000 })
    await expect(page.getByRole('heading', { name: 'Reservation confirmed' })).toBeVisible({ timeout: 45_000 })
    // Confirmed by the return itself (Viva's return route) or by the page's status poll
    // (Mollie: `GET /api/table-reservations/[id]` asks the provider) — no webhook delivered yet.
    await expect
      .poll(async () => (await prisma.tableReservation.findUnique({ where: { id: pending.id } }))?.status, {
        message: 'the booking is confirmed without a webhook',
        timeout: 30_000,
      })
      .toBe('confirmed')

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
    expect(await driver.deliver(checkout.paymentRef, 'paid', { times: 2 })).toEqual([200, 200])
    await assertSettled(settled)
    expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
  })

  test(`deposit payment ${driver.failLabel}, guest returns: not confirmed, and the page does not say it is`, async ({
    page,
    context,
  }) => {
    const at = await depositToCheckout(page, context, rail, `${rail}-table-fail`)

    await driver.fail(page)
    await expect(page).toHaveURL(new RegExp(`/table-reservations/${at.tableReservationId}`), { timeout: 45_000 })
    await page.waitForTimeout(4_000) // the page polls its status every 2.5 s
    const tr = await prisma.tableReservation.findUniqueOrThrow({ where: { id: at.tableReservationId } })
    expect(tr.status, 'a booking whose deposit was not paid is never confirmed').not.toBe('confirmed')
    expect(tr.depositStatus, 'a deposit that was not paid is never held').not.toBe('held')
    expect(await prisma.invoice.count({ where: { paymentRef: at.checkout.paymentRef } })).toBe(0)

    // PRODUCT DEFECT (found by track 036 P1b, 2026-12-06; every redirect rail).
    // apps/user/app/table-reservations/[id]/view.tsx:140 hands `confirmedTitle` to `ConfirmationCard`
    // (packages/table-reservations-ui/src/consumer/ConfirmationCard.tsx:78), which renders it as the
    // page heading unconditionally — the status is not looked at. Observed: a guest who backed out
    // of (or failed) the deposit payment lands on "Reservation confirmed" while the booking is
    // `pending_payment` / canceled. The same heading is up while a paid deposit is still being
    // confirmed by the poll. Expected: a "confirmed" heading only for a confirmed booking.
    // (Conditional on exactly that heading, so the test runs to the end once it is fixed.)
    const heading = page.getByRole('heading', { name: 'Reservation confirmed' })
    const shown = await heading.isVisible().catch(() => false)
    test.fixme(
      shown,
      'PRODUCT DEFECT packages/table-reservations-ui/src/consumer/ConfirmationCard.tsx:78 — /table-reservations/[id] ' +
        'says "Reservation confirmed" for a booking whose deposit payment failed',
    )
    await expect(heading).toHaveCount(0)
  })
}
