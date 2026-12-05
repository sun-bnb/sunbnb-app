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

const CRON_SECRET = process.env.CRON_SECRET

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

  const result = await prisma.reservation.deleteMany({
    where: {
      ...(siteScope ? { siteId: siteScope } : {}),
      // I4 deletable rule (track 018): a row that ever produced money evidence
      // — ANY TillEntry (voided included: refund audit) or invoice — is NEVER
      // hard-deleted. Settled walk-ins and receipted rows survive the sweep as
      // queryable history (they already read as released via the stay-over
      // rule); only zero-money rows (holds, comps, unsettled walk-ins,
      // abandoned checkouts, failed payments) are GC'd.
      tillEntries: { none: {} },
      invoices: { none: {} },
      OR: [
        {
          status: { in: [ RESERVATION_PENDING, RESERVATION_PROCESSING ] },
          createdAt: { lt: cutoffPending },
          // Never GC an occupied walk-in mid-collection: a QR collection flips an
          // already-seated walk-in (old createdAt) to PROCESSING, which would
          // otherwise be swept on the next run. Abandoned ONLINE checkouts are
          // operationalStatus 'expected' and still cleaned.
          operationalStatus: { notIn: [ OP_WALKED_IN, OP_CHECKED_IN ] },
        },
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

  return Response.json({ deleted: result.count, capReleased, ...(siteScope ? { siteId: siteScope } : {}) })

}
