import { request } from '@playwright/test'
import { psql } from './db'
import { overlay, PARTNER_APP, USER_APP } from './env'
import { E2E_ID_PREFIX } from './ids'

// The two scheduled jobs the payment flows lean on, called by the test itself with the dummy
// secrets of the mode's env overlay (the servers were booted with the same file), plus the
// timestamp backdating both jobs key on.
//
// BOTH JOBS ARE GLOBAL over the dev database (no site scope):
//   - reconcile resolves every stuck `processing` payable older than 15 min. On a dev DB that is
//     accepted (it only confirms / fails what a provider already decided).
//   - cleanup DELETES stale pending / processing reservations older than 15 min — the
//     developer's own abandoned checkouts included. Call it only from a test that says so.

async function call(base: string, path: string, secret: string | undefined, name: string, method: 'GET' | 'POST') {
  if (!secret) throw new Error(`e2e/env overlay does not set ${name}`)
  const api = await request.newContext({ ignoreHTTPSErrors: true })
  try {
    const res = await api.fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${secret}` },
      timeout: 120_000,
    })
    const text = await res.text()
    if (!res.ok()) throw new Error(`${path} answered HTTP ${res.status()}: ${text.slice(0, 300)}`)
    try {
      return JSON.parse(text) as Record<string, unknown>
    } catch {
      return { raw: text }
    }
  } finally {
    await api.dispose()
  }
}

export interface ReconcileBucket {
  processed: number
  failed: number
  errors: number
}

export type ReconcileResults = Record<'reservations' | 'orders' | 'rentals' | 'tabs' | 'deposits', ReconcileBucket>

/**
 * `POST /api/reconcile` on the user app (`Bearer RECONCILIATION_SECRET`). Returns the route's
 * per-kind `results` buckets (`{ status, checked, results }` → `results`).
 */
export async function runReconcile(): Promise<ReconcileResults> {
  const body = await call(
    USER_APP,
    '/api/reconcile',
    overlay().RECONCILIATION_SECRET,
    'RECONCILIATION_SECRET',
    'POST',
  )
  if (!body.results) throw new Error(`/api/reconcile returned no results: ${JSON.stringify(body).slice(0, 300)}`)
  return body.results as ReconcileResults
}

/**
 * `GET /api/reservations-cleanup` on the partner app (`Bearer CRON_SECRET`, as Vercel Cron calls
 * it). GLOBAL and DESTRUCTIVE — see the header.
 */
export async function runCleanup(): Promise<Record<string, unknown>> {
  return call(PARTNER_APP, '/api/reservations-cleanup', overlay().CRON_SECRET, 'CRON_SECRET', 'GET')
}

/**
 * Move a row's timestamps `minutes` into the past (raw SQL: Prisma manages `updatedAt` itself).
 * Only e2e rows (`ce2e…` ids) can be backdated. The timestamp columns are `createdAt` /
 * `updatedAt` on the older tables and `created_at` / `updated_at` on the newer ones — resolved
 * from the catalog, so pass the TABLE name as it is in Postgres (`Reservation`, `Order`,
 * `RentalBooking`, `table_tab`, `table_reservation`).
 */
export function backdate(
  table: string,
  id: string,
  columns: { createdAt?: boolean; updatedAt?: boolean },
  minutes: number,
): void {
  if (!/^[A-Za-z_]+$/.test(table)) throw new Error(`backdate: bad table name "${table}"`)
  if (!new RegExp(`^${E2E_ID_PREFIX}[a-z0-9]{21}$`).test(id)) throw new Error(`backdate: "${id}" is not an e2e row id`)
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('backdate: minutes must be > 0')
  const wanted = [columns.createdAt ? 'created' : null, columns.updatedAt ? 'updated' : null].filter(Boolean)
  if (wanted.length === 0) throw new Error('backdate: name createdAt and/or updatedAt')

  const existing = psql(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}';`,
  )
    .split('\n')
    .map((c) => c.trim())
  const sets = wanted.map((w) => {
    const column = [`${w}At`, `${w}_at`].find((c) => existing.includes(c))
    if (!column) throw new Error(`backdate: table "${table}" has no ${w}At / ${w}_at column`)
    return `"${column}" = now() - interval '${Math.round(minutes)} minutes'`
  })
  const updated = psql(`UPDATE "${table}" SET ${sets.join(', ')} WHERE id = '${id}' RETURNING id;`)
  if (!updated.includes(id)) throw new Error(`backdate: no row ${id} in "${table}"`)
}
