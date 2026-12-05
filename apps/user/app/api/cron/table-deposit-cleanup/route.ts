/**
 * Cron: Reap stale deposit holds
 *
 * Deletes PENDING_PAYMENT table reservations whose deposit was never collected
 * (older than 20 min), so abandoned checkouts stop blocking the slot. Each hold's provider
 * checkout is closed first (`abandonDepositCheckout`); a hold the provider says is PAID is
 * confirmed instead of deleted (confirmation email once). Scheduled every 15 min in
 * `vercel.json`. Protected by CRON_SECRET; gated by the `restaurants` flag.
 *
 * GET /api/cron/table-deposit-cleanup
 */

import { NextResponse } from 'next/server'
import { cleanupStalePendingDeposits } from '@repo/table-reservations-core'
import { abandonDepositCheckout } from '@repo/data/payment-abandon'
import { isFlagEnabled } from '@/app/flags'
import { onPaymentState } from '@/app/api/_lib/payment-events'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) {
    return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 503 })
  }
  if (request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!(await isFlagEnabled('restaurants'))) {
    return NextResponse.json({ ok: true, removed: 0, skipped: 'flag_off' })
  }
  const { removed, paid, skipped } = await cleanupStalePendingDeposits(20, abandonDepositCheckout)
  // Paid but unconfirmed (webhook lost): confirm through the guarded path (emails once).
  let confirmed = 0
  for (const { ref } of paid) {
    try {
      const res = await onPaymentState(null, ref, 'paid')
      if (res.outcome === 'confirmed') confirmed++
    } catch (err) {
      console.error('[table-deposit-cleanup] confirm failed for', ref, err)
    }
  }
  return NextResponse.json({ ok: true, removed, confirmed, skipped })
}
