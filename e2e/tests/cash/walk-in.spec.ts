import { test, expect } from '../../fixtures'
import { prisma } from '../../support/prisma'
import { PARTNERS, seedEmployee, seedManageToken, seedSeats, seedSite } from '../../support/seed'
import { openManage, presetWorker, tapSeat } from '../../support/manage'
import { assertSettled } from '../../support/invariants'

/**
 * cash / walk-in — the manage grid sells a sunbed for CASH, and refunds it.
 *
 * Cash never carries the Sunbnb fee and never involves the platform: the walk-in is
 * `paid-in-cash` with no payment ref and no fee, ONE un-voided `till_entry` of the venue price
 * and a PARTNER receipt — NO PLATFORM invoice. Unreserving it ("Refund") keeps the row as
 * `refunded`, voids the till entry and issues a credit note against the receipt; the seat is
 * free again.
 *
 * Seed facts: the manage token (`resources` ⊇ ['all']); a paid site (type `paid` + price);
 * nothing else — a cash seat walk-in has no plan gate and needs no worker (an `Employee` is
 * optional: when one is set on the device, the till entry and the booking carry it).
 */

const PRICE = 10

test('cash walk-in: till entry + PARTNER receipt, no fee, no PLATFORM invoice @critical', async ({
  page,
  pageErrors,
}) => {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: 0.49 })
  const [bed] = await seedSeats(site, 1)
  const token = await seedManageToken(PARTNERS.demo)
  const worker = await seedEmployee(PARTNERS.demo)
  await presetWorker(page, site.id, worker.id)

  await openManage(page, site.id, token.id, bed!.id)
  await tapSeat(page, bed!.id, page.getByText('Walk-in — how are they paying?'))
  await page.getByRole('button', { name: 'Cash', exact: true }).click()
  // No confirm step: the panel closes when the sale is recorded.
  await expect(page.getByText('Walk-in — how are they paying?')).toHaveCount(0, { timeout: 30_000 })

  const reservation = await prisma.reservation.findFirstOrThrow({
    where: { siteId: site.id },
    include: { tillEntries: true },
  })
  expect(reservation.operationalStatus).toBe('walked-in')
  expect(reservation.userId, 'a walk-in is filed under the site owner').toBe(PARTNERS.demo.userId)
  expect(reservation.employeeId, 'the sale is attributed to the device worker').toBe(worker.id)
  expect(reservation.tillEntries[0]?.employeeId).toBe(worker.id)

  await assertSettled({ kind: 'cash-reservation', id: reservation.id, venueAmount: PRICE })
  expect(pageErrors, `uncaught page errors: ${pageErrors.join(' | ')}`).toEqual([])
})

test('cash walk-in refunded from the grid: till entry voided, credit note, seat free', async ({ page }) => {
  const site = await seedSite({ provider: 'demo', paid: true, price: PRICE, fee: 0.49 })
  const [bed] = await seedSeats(site, 1)
  const token = await seedManageToken(PARTNERS.demo)

  await openManage(page, site.id, token.id, bed!.id)
  await tapSeat(page, bed!.id, page.getByText('Walk-in — how are they paying?'))
  await page.getByRole('button', { name: 'Cash', exact: true }).click()
  await expect(page.getByText('Walk-in — how are they paying?')).toHaveCount(0, { timeout: 30_000 })
  const reservation = await prisma.reservation.findFirstOrThrow({ where: { siteId: site.id } })
  await assertSettled({ kind: 'cash-reservation', id: reservation.id, venueAmount: PRICE })

  // Reload so the grid shows the seat as occupied, then refund it.
  await openManage(page, site.id, token.id, bed!.id)
  const refund = page.getByRole('button', { name: 'Refund', exact: true })
  await tapSeat(page, bed!.id, refund)
  await refund.click()
  await expect(
    page.getByText('Refunding €10.00 — removed from the till; hand the cash back to the guest. The seat frees up.'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()

  await expect
    .poll(async () => (await prisma.reservation.findUnique({ where: { id: reservation.id } }))?.status, {
      message: 'the walk-in is refunded',
      timeout: 30_000,
    })
    .toBe('refunded')
  // The credit note is written right after the status flips.
  await expect
    .poll(() => prisma.invoice.count({ where: { reservationId: reservation.id, creditsInvoiceId: { not: null } } }), {
      message: 'a credit note is issued against the receipt',
      timeout: 15_000,
    })
    .toBe(1)
  const till = await prisma.tillEntry.findMany({ where: { reservationId: reservation.id } })
  expect(till.length).toBe(1)
  expect(till[0]!.voidedAt, 'the till entry is voided, not deleted').not.toBeNull()

  await assertSettled({ kind: 'cash-reservation', id: reservation.id, venueAmount: PRICE, refunded: true })
})
