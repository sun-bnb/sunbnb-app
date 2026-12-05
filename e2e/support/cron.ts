import { request } from '@playwright/test'
import { psql } from './db'
import { overlay, PARTNER_APP, USER_APP } from './env'
import { E2E_ID_PREFIX } from './ids'

// The two scheduled jobs the payment flows lean on, called by the test itself with the dummy
// secrets of the mode's env overlay (the servers were booted with the same file), plus the
// timestamp backdating both jobs key on.
//
// BOTH JOBS ARE GLOBAL over the database when called without a scope, and the suite runs on the
// developer's dev DB: an unscoped cleanup would hard-delete the developer's own stale pending
// reservations, an unscoped reconcile would poll their stale refs at real providers. So both
// helpers REQUIRE a site id and pass it as `?siteId=` (honoured by the routes only behind the
// secret — track 036 harness seam):
//   - cleanup  → only `Reservation` rows of that site;
//   - reconcile → reservations / orders / rentals of that site, tabs of that site or of the
//     restaurant linked to it, table deposits of the restaurant linked to it. A restaurant with
//     NO site link is out of reach of a scoped run: seed restaurants linked to a site.

function scopedPath(path: string, siteId: string): string {
  if (!new RegExp(`^${E2E_ID_PREFIX}[a-z0-9]{21}$`).test(siteId ?? '')) {
    throw new Error(`cron helpers need an e2e site id (ce2e…) as their scope; got "${siteId}"`)
  }
  return `${path}?siteId=${siteId}`
}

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
 * per-kind `results` buckets (`{ status, checked, results }` → `results`), scoped to ONE site.
 */
export async function runReconcile(siteId: string): Promise<ReconcileResults> {
  const body = await call(
    USER_APP,
    scopedPath('/api/reconcile', siteId),
    overlay().RECONCILIATION_SECRET,
    'RECONCILIATION_SECRET',
    'POST',
  )
  if (!body.results) throw new Error(`/api/reconcile returned no results: ${JSON.stringify(body).slice(0, 300)}`)
  return body.results as ReconcileResults
}

/**
 * `GET /api/reservations-cleanup` on the partner app (`Bearer CRON_SECRET`, as Vercel Cron calls
 * it), scoped to ONE site. DESTRUCTIVE inside the scope: deletes that site's stale reservations.
 * Returns `{ deleted, capReleased, siteId }`.
 */
export async function runCleanup(siteId: string): Promise<{ deleted: number; capReleased: number; siteId?: string }> {
  const body = await call(
    PARTNER_APP,
    scopedPath('/api/reservations-cleanup', siteId),
    overlay().CRON_SECRET,
    'CRON_SECRET',
    'GET',
  )
  if (body.siteId !== siteId) {
    // The route ignored the scope (an older build?) — that was a GLOBAL sweep. Say so loudly.
    throw new Error(`/api/reservations-cleanup did not confirm the site scope: ${JSON.stringify(body)}`)
  }
  return body as { deleted: number; capReleased: number; siteId?: string }
}

/**
 * The card-present recovery sweep of track 036 fix M6 — `GET /api/cron/collect-reconcile` on the
 * PARTNER app (`Bearer CRON_SECRET`, optional `?siteId=`): for every reservation stuck in
 * `processing` with a `viva_` / `stripe_pi_` ref it runs the same path as the staff poll
 * (`getCollectStatus` → `reverifyAndFinalizeReservation`). The route DOES NOT EXIST YET: this
 * helper returns the HTTP status instead of throwing, so a red test can name the 404.
 */
export async function runCollectReconcile(
  siteId: string,
): Promise<{ httpStatus: number; body: Record<string, unknown> | null }> {
  const secret = overlay().CRON_SECRET
  if (!secret) throw new Error('e2e/env overlay does not set CRON_SECRET')
  const api = await request.newContext({ ignoreHTTPSErrors: true })
  try {
    const res = await api.get(PARTNER_APP + scopedPath('/api/cron/collect-reconcile', siteId), {
      headers: { authorization: `Bearer ${secret}` },
      timeout: 120_000,
    })
    let body: Record<string, unknown> | null = null
    try {
      body = (await res.json()) as Record<string, unknown>
    } catch {
      /* a 404 page is HTML */
    }
    return { httpStatus: res.status(), body }
  } finally {
    await api.dispose()
  }
}

/**
 * Move a row's timestamps `minutes` into the past (raw SQL: Prisma manages `updatedAt` itself).
 * Only rows the SUITE owns can be backdated: the row's own id is `ce2e…` (seeded by a test), or
 * the row was created by the product on an e2e site / restaurant (its `site_id` / `restaurant_id`
 * is `ce2e…`) — the UPDATE itself carries that condition, so a developer's row can never match.
 * The timestamp columns are `createdAt` / `updatedAt` on the older tables and `created_at` /
 * `updated_at` on the newer ones — resolved from the catalog, so pass the TABLE name as it is in
 * Postgres (`Reservation`, `Order`, `RentalBooking`, `table_tab`, `table_reservation`).
 */
export function backdate(
  table: string,
  id: string,
  columns: { createdAt?: boolean; updatedAt?: boolean },
  minutes: number,
): void {
  if (!/^[A-Za-z_]+$/.test(table)) throw new Error(`backdate: bad table name "${table}"`)
  if (!/^c[a-z0-9]{24,31}$/.test(id)) throw new Error(`backdate: "${id}" is not an entity id`)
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
  // e2e ownership, enforced in SQL: the row itself, or the site / restaurant it hangs off.
  const owned = ['id', 'site_id', 'siteId', 'restaurant_id', 'restaurantId']
    .filter((c) => existing.includes(c))
    .map((c) => `"${c}" LIKE '${E2E_ID_PREFIX}%'`)
  const updated = psql(
    `UPDATE "${table}" SET ${sets.join(', ')} WHERE id = '${id}' AND (${owned.join(' OR ')}) RETURNING id;`,
  )
  if (!updated.includes(id)) throw new Error(`backdate: no e2e-owned row ${id} in "${table}"`)
}
