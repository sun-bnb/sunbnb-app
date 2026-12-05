import prisma from '@repo/data/PrismaCient'
import { Prisma } from '@prisma/client'
import dayjs from 'dayjs'
import { NextRequest } from 'next/server'
import { auth } from '@/app/auth'
import {
  RESERVATION_PENDING,
  RESERVATION_PROCESSING,
  RESERVATION_PAYMENT_FAILED,
  RESERVATION_PAID_IN_CASH,
  RESERVATION_HELD,
  OP_WALKED_IN,
  OP_CHECKED_IN,
} from '@repo/data/reservation-status'
import { releaseAbandonedCapEntries } from '@repo/data/commission-cap'
import { abandonCheckout } from '@repo/data/payment-abandon'
import { confirmPaidByRef } from '@repo/data/payment-confirm'

const CRON_SECRET = process.env.CRON_SECRET

/** Pending/processing candidates examined per run (each may cost provider calls). */
const PENDING_BATCH = 300

/** Entity ids are CUIDs (`c` + 24 or more lowercase alphanumerics). */
const SITE_ID = /^c[a-z0-9]{24,}$/

export async function GET(request: Request) {

  if (!CRON_SECRET) {
    return Response.json({ error: 'CRON_SECRET not configured' }, { status: 503 })
  }

  // Require either a valid cron secret or an authenticated session
  const authHeader = request.headers.get('authorization')
  const hasCronAuth = authHeader === `Bearer ${CRON_SECRET}`

  if (!hasCronAuth) {
    const session = await auth()
    if (!session?.user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }
  }

  // Optional `?siteId=` scope (track 036): sweep ONE site only. Honoured only for a request
  // carrying the cron secret — never on the session path, where the parameter is ignored. It is
  // a harness seam: the e2e suite runs on a developer's database, where the unscoped sweep would
  // also delete the developer's own stale rows. Vercel Cron sends no parameter (global sweep).
  const scopeParam = new URL(request.url).searchParams.get('siteId')
  let siteScope: string | null = null
  if (hasCronAuth && scopeParam !== null) {
    if (!SITE_ID.test(scopeParam)) {
      return Response.json({ error: 'Invalid siteId' }, { status: 400 })
    }
    siteScope = scopeParam
  }

  const cutoffPending = new Date(Date.now() - 15 * 60 * 1000)
  const cutoffPaymentFailed = new Date(Date.now() - 24 * 60 * 60 * 1000)
  const cutoffPaidInCash = dayjs().startOf('day').toDate()
  const now = new Date()

  // I4 deletable rule (track 018): a row that ever produced money evidence
  // — ANY TillEntry (voided included: refund audit) or invoice — is NEVER
  // hard-deleted. Settled walk-ins and receipted rows survive the sweep as
  // queryable history (they already read as released via the stay-over
  // rule); only zero-money rows (holds, comps, unsettled walk-ins,
  // abandoned checkouts, failed payments) are GC'd.
  const baseWhere: Prisma.ReservationWhereInput = {
    ...(siteScope ? { siteId: siteScope } : {}),
    tillEntries: { none: {} },
    invoices: { none: {} },
  }

  const pendingClause: Prisma.ReservationWhereInput = {
    status: { in: [ RESERVATION_PENDING, RESERVATION_PROCESSING ] },
    createdAt: { lt: cutoffPending },
    // Never GC an occupied walk-in mid-collection: a QR collection flips an
    // already-seated walk-in (old createdAt) to PROCESSING, which would
    // otherwise be swept on the next run. Abandoned ONLINE checkouts are
    // operationalStatus 'expected' and still cleaned.
    operationalStatus: { notIn: [ OP_WALKED_IN, OP_CHECKED_IN ] },
  }

  // Track 036 M2 / G1: an abandoned checkout may still be paid at the provider. Ask first —
  // `abandonCheckout` closes the provider checkout where the provider allows (the payment attempt
  // survives the delete, so a LATE payment is refunded automatically) and says per row:
  //   deletable → delete; paid → confirm it, never delete; unknown → skip this run.
  const candidates = await prisma.reservation.findMany({
    where: { ...baseWhere, ...pendingClause },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    // Bounded: each candidate may cost provider calls. The backlog drains over successive runs.
    take: PENDING_BATCH,
  })
  const candidateIds = (candidates ?? []).map((c) => c.id)

  const deletableIds: string[] = []
  let confirmed = 0
  let refunded = 0
  let skipped = 0
  if (candidateIds.length > 0) {
    const verdicts = await abandonCheckout('reservation', candidateIds)
    for (const id of candidateIds) {
      const v = verdicts[id]
      if (v?.verdict === 'deletable') {
        deletableIds.push(id)
      } else if (v?.verdict === 'paid' && v.paidRef) {
        try {
          const outcome = await confirmPaidByRef(v.paidRef)
          if (outcome.outcome === 'confirmed' || outcome.outcome === 'already') confirmed++
          else if (outcome.outcome === 'orphan_refunded') refunded++
          else skipped++
        } catch (err) {
          console.error('[reservations-cleanup] confirm failed for', id, err)
          skipped++
        }
      } else {
        skipped++
      }
    }
  }

  const result = await prisma.reservation.deleteMany({
    where: {
      ...baseWhere,
      OR: [
        // Re-applies the full original filter next to the verdict: a row that changed between the
        // verdict and the delete (paid, claimed by a walk-in, invoiced) no longer matches.
        { ...pendingClause, id: { in: deletableIds } },
        {
          status: RESERVATION_PAYMENT_FAILED,
          createdAt: { lt: cutoffPaymentFailed }
        },
        {
          status: { in: [ RESERVATION_PAID_IN_CASH, RESERVATION_HELD ] },
          createdAt: {
            lt: cutoffPaidInCash,
          },
          to: {
            lt: now,
          }
        }
      ]
    }
  })

  // CR-002: give monthly-cap headroom back for charges that never completed (rows just deleted,
  // payment_failed, canceled). Never blocks the sweep above.
  // A site-scoped sweep skips it: the cap release is account-wide (not site-keyed) and the next
  // unscoped run picks the entries up.
  let capReleased = 0
  if (!siteScope) {
    try {
      capReleased = await releaseAbandonedCapEntries()
    } catch (err) {
      console.error('[reservations-cleanup] commission-cap release failed:', err)
    }
  }

  return Response.json({ deleted: result.count, capReleased, confirmed, refunded, skipped, ...(siteScope ? { siteId: siteScope } : {}) })

}
