import { randomUUID } from 'crypto'
import { test, expect } from '../../fixtures'
import { backdate, runReconcile } from '../../support/cron'
import { guestEmail } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { seedReservation, seedSeats, seedSite } from '../../support/seed'
import { assertNoOrphans, assertSettled } from '../../support/invariants'

/**
 * demo / recovery — the baseline of "eventual completion": a payment that was taken but whose
 * confirmation never ran is finished by the reconcile job.
 *
 * Simulated directly in the DB (the demo rail confirms synchronously, so the interruption cannot
 * be produced through the UI): an e2e reservation in `processing` with a `pi_demo_…` ref and the
 * guest-fee snapshot, NO invoices, last touched 16 minutes ago (the job's threshold is 15).
 * `POST /api/reconcile` must leave it fully settled: complete, PARTNER + GUEST invoices from the
 * SNAPSHOT (never recomputed), seat held, one confirmation email.
 *
 * Reconcile is global over the dev database (accepted — see support/cron.ts).
 */
test('reconcile completes a paid reservation whose confirmation was interrupted @critical', async () => {
  const site = await seedSite({ provider: 'demo', paid: true, price: 10, fee: 0.49 })
  const seats = await seedSeats(site, 1)
  const email = guestEmail('recovery')
  const ref = `pi_demo_${Date.now()}`
  const reservation = await seedReservation(site, seats, {
    anonId: randomUUID(),
    status: 'processing',
    guestEmail: email,
    paymentAmount: 10,
  })
  await prisma.reservation.update({
    where: { id: reservation.id },
    // The snapshot differs from what the site would resolve to NOW only if someone recomputes.
    data: { paymentRef: ref, guestServiceFee: 0.49 },
  })
  backdate('Reservation', reservation.id, { updatedAt: true }, 16)
  expect(await prisma.invoice.count({ where: { reservationId: reservation.id } })).toBe(0)

  // The job is global: its buckets also count the developer's own stale rows (which may error —
  // e.g. refs of a retired provider), so only "at least ours" can be asserted from the response.
  const result = await runReconcile()
  expect(result.reservations, `reconcile reports a reservations bucket: ${JSON.stringify(result)}`).toBeTruthy()
  expect(result.reservations.processed, 'at least this reservation was confirmed').toBeGreaterThanOrEqual(1)

  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: 10, fee: 0.49, paymentRef: ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
  await assertNoOrphans(site.id)

  // Idempotent: a second pass changes nothing (no second invoice, no second email).
  await runReconcile()
  await assertSettled({
    kind: 'reservation',
    id: reservation.id,
    paid: { venueAmount: 10, fee: 0.49, paymentRef: ref },
    guestEmail: email,
    seatIds: seats.map((s) => s.id),
  })
})
