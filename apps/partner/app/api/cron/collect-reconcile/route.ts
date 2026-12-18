/**
 * GET /api/cron/collect-reconcile -- every 5 minutes (vercel.json). Track 036 M6 / gap G4.
 *
 * A card-present sale (Viva Cloud Terminal `viva_…`, Stripe Tap to Pay `stripe_pi_…`) has no
 * webhook the user app could act on, the user-app reconcile skips those refs, and the Viva
 * terminal stub's store lives in THIS process. So if staff never poll `getCollectStatus` after the
 * card was tapped, an approved sale would stay `processing` for ever. This sweep re-verifies every
 * such reservation through the SAME path as the staff poll (`lib/collect-settle.ts`):
 *
 *   approved → collected + invoiced · declined / aborted → the machine's revert (unsettled cash,
 *   bed kept) · still undecided at the provider → LEFT ALONE.
 *
 * Idempotent: a settled row leaves the candidate set, a second pass is a no-op.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET` only (503 when CRON_SECRET is unset, 401 otherwise).
 * After the card-present loop it runs `sweepCollectRollbacks` (counts in `rollback`).
 * Optional `?siteId=<cuid>` scopes the sweep to one site (harness seam, behind the secret).
 * Rentals have no card-present collect path (QR checkout only), so only reservations are swept.
 */
import prisma from '@repo/data/PrismaCient'
import { RESERVATION_PROCESSING } from '@repo/data/reservation-status'
import { REF_PREFIX, isCardPresentRef } from '@repo/data/payment-refs'
import { reverifyCollectingReservation } from '@/lib/collect-settle'
import { sweepCollectRollbacks, type SweepCollectRollbacksResult } from '@repo/data/collect-sweep'

export const dynamic = 'force-dynamic'

const CRON_SECRET = process.env.CRON_SECRET

/** A sale younger than this is still on the reader / being polled by staff: not ours yet. */
const MIN_AGE_MS = 2 * 60 * 1000
/** Rows per run; the sweep runs every 5 minutes, the backlog drains. */
const BATCH = 100
/** Entity ids are CUIDs (`c` + 24 or more lowercase alphanumerics). */
const SITE_ID = /^c[a-z0-9]{24,}$/

export async function GET(request: Request) {
  if (!CRON_SECRET) {
    return Response.json({ error: 'CRON_SECRET not configured' }, { status: 503 })
  }
  if (request.headers.get('authorization') !== `Bearer ${CRON_SECRET}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const scopeParam = new URL(request.url).searchParams.get('siteId')
  if (scopeParam !== null && !SITE_ID.test(scopeParam)) {
    return Response.json({ error: 'Invalid siteId' }, { status: 400 })
  }

  const candidates = await prisma.reservation.findMany({
    where: {
      ...(scopeParam ? { siteId: scopeParam } : {}),
      status: RESERVATION_PROCESSING,
      updatedAt: { lt: new Date(Date.now() - MIN_AGE_MS) },
      OR: [
        { paymentRef: { startsWith: REF_PREFIX.vivaTerminal } },
        { paymentRef: { startsWith: REF_PREFIX.stripeTerminal } },
      ],
    },
    select: { id: true, paymentRef: true },
    orderBy: { updatedAt: 'asc' },
    take: BATCH,
  })

  const counts = { collected: 0, reverted: 0, undecided: 0, changed: 0, errors: 0 }
  let checked = 0
  for (const row of candidates ?? []) {
    // The prefix filter above is coarse; the shared predicate is the rule.
    if (!isCardPresentRef(row.paymentRef)) continue
    checked++
    try {
      const outcome = await reverifyCollectingReservation(row.id, row.paymentRef)
      if (outcome === 'complete') counts.collected++
      else if (outcome === 'reverted' || outcome === 'rolled-back') counts.reverted++
      else if (outcome === 'pending') counts.undecided++
      else counts.changed++
    } catch (err) {
      counts.errors++
      console.error('[collect-reconcile] failed for', row.id, err)
    }
  }

  // The interruption net (founder 2026-12-17): marked card walk-ins whose collect never started or
  // went stale are rolled back (seat free / hold restored); paid ones are confirmed. A failing
  // sweep never fails the card-present loop above.
  let rollback: SweepCollectRollbacksResult | { error: string }
  try {
    rollback = await sweepCollectRollbacks({ ...(scopeParam ? { siteId: scopeParam } : {}) })
  } catch (err) {
    console.error('[collect-reconcile] rollback sweep failed', err)
    rollback = { error: 'rollback sweep failed' }
  }

  return Response.json({ checked, ...counts, rollback, ...(scopeParam ? { siteId: scopeParam } : {}) })
}
