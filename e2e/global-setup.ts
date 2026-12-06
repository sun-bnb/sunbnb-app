import { request, type FullConfig } from '@playwright/test'
import { readdirSync } from 'fs'
import path from 'path'
import { REPO_ROOT, e2eMode, isOnboardingRun, isRemote, overlay, PARTNER_APP, USER_APP, type E2EMode } from './support/env'
import { FAKE_MOLLIE_ORIGIN, startFakeMollie } from './support/fake-mollie'
import { prisma } from './support/prisma'
import { sweep } from './support/sweep'
import { PARTNERS, ensurePartners } from './support/seed'
import { RAILS, READY_RAILS, railDriver, railReadiness, ALL_RAILS } from './support/providers/rail'
import { mollieApiReachable } from './support/providers/mollie-api'
import { clearOutbox } from './support/outbox'
import { E2E_ID_PREFIX } from './support/ids'
import { stripeAccountId, stripeClient } from './support/providers/stripe-api'

// Runs once, after the webServers are up and before any test (track 036):
//   1. the dev database answers,
//   2. leftovers of a crashed run are swept and the persistent e2e partners exist,
//      PROVIDER PREREQUISITES (live mode) — a real-provider rail (Mollie; Stripe from P1c) runs only
//      when its persistent partner is connected in the dev database (`railReadiness`); otherwise
//      its project is skipped with the reason and the rail is left out of `RAILS`. A partner that
//      looks connected but whose token the provider rejects aborts the run (reconnect, or
//      `E2E_RAILS=viva`),
//   3. MODE PROBE — both apps must report this run's mode in `X-E2E-Mode` (set in each
//      next.config.mjs only when E2E_MODE is in the server's env). A missing header means the
//      server was not booted through the e2e overlay (a plain `npm run dev`); a different value
//      means a server of the other mode is still up. Either way the run aborts: demo mode is
//      compile-time, so tests against the wrong server prove nothing.
//   4. the heavy routes are compiled once so Turbopack's first compile is not charged to a test.

async function probe(app: string, url: string, mode: E2EMode): Promise<void> {
  const api = await request.newContext({ ignoreHTTPSErrors: true })
  try {
    let got: string | undefined
    try {
      const res = await api.get(url, { maxRedirects: 0, timeout: 120_000 })
      got = res.headers()['x-e2e-mode']
    } catch (err) {
      throw new Error(`[e2e] ${app} app is not reachable at ${url}: ${(err as Error).message}`)
    }
    if (got !== mode) {
      const why = got
        ? `it is running in E2E mode "${got}"`
        : 'it sends no X-E2E-Mode header, so it was not started through the e2e overlay (e.g. a plain `npm run dev`)'
      throw new Error(
        `[e2e] Wrong server on ${url}: this run is E2E_MODE=${mode}, but ${why}.\n` +
          `      Stop the servers on :3001 / :3002 / :3011 (lsof -ti:3001,3002,3011 | xargs kill) and re-run ` +
          `without E2E_REUSE, or start them with e2e/env/${mode}.env sourced.`,
      )
    }
  } finally {
    await api.dispose()
  }
}

async function warmUp(mode: E2EMode): Promise<void> {
  // A CUID-shaped id that matches nothing: the routes compile, no row is needed.
  const none = `${E2E_ID_PREFIX}0warmup00000000000000`
  const day = new Date().toISOString()
  const user = [
    '/',
    `/sites/${none}`,
    `/api/sites/${none}/availability?from=${day}&to=${new Date(Date.now() + 3_600_000).toISOString()}`,
    `/api/sites/${none}/daily-availability`,
    `/api/reservations/${none}`,
    `/reservations/${none}`,
    '/payment/complete',
    '/sign-in',
    '/api/auth/csrf',
    // QR / POS, brand page, F&B, dine-in, rentals, table bookings.
    '/q/S-000000',
    '/q/S-000000/1-1-1',
    `/sites/${none}/pos`,
    `/sites/${none}/pos/${none}`,
    '/s/e2e-warmup',
    `/tables/${none}`,
    `/tabs/${none}/receipt`,
    `/reservations/rental/${none}`,
    `/api/sites/${none}/rental-availability?from=${day}&to=${new Date(Date.now() + 3_600_000).toISOString()}`,
    `/sites/${none}/table`,
    `/table-reservations/${none}`,
    `/api/restaurants/${none}/availability?date=${day.slice(0, 10)}&partySize=2`,
    '/api/reconcile',
    // Live mode: the neutral checkout route, the Viva stub page, its return route and webhook.
    ...(mode === 'live'
      ? [
          '/api/payment/create',
          // The dedicated Mollie create routes and the Mollie webhook (GET → 405, but they compile).
          '/api/payment/mollie/create-payment',
          '/api/payment/mollie/create-rental-payment',
          '/api/order-payment/mollie/create-payment',
          '/api/tab-payment/mollie/create-payment',
          `/api/table-reservations/${none}/deposit/mollie`,
          '/api/webhooks/mollie',
          '/payment/viva/stub?ref=1000000000000000',
          '/api/payment/viva/return',
          '/api/webhooks/viva',
          `/payment/complete?reservationId=${none}`,
          `/payment/complete/rental?rentalBookingId=${none}`,
        ]
      : []),
  ]
  // The token-gated staff surfaces (an unknown key still compiles the route).
  const partner = [
    '/',
    `/sites/${none}/manage/sunbeds?key=${none}`,
    `/restaurants/${none}/orders?key=${none}`,
    '/api/manage/rpc', // GET → 405, but the route (and the whole manage action graph) compiles
  ]
  const api = await request.newContext({ ignoreHTTPSErrors: true })
  try {
    for (const [base, paths] of [[USER_APP, user], [PARTNER_APP, partner]] as const) {
      for (const p of paths) {
        const started = Date.now()
        try {
          const res = await api.get(base + p, { timeout: 150_000, maxRedirects: 0 })
          console.log(`[e2e] warm ${base.slice(-4)}${p.split('?')[0]} → ${res.status()} in ${Date.now() - started}ms`)
        } catch (err) {
          // A warm-up miss only costs time later; the tests decide pass/fail.
          console.warn(`[e2e] warm-up of ${p} failed: ${(err as Error).message.split('\n')[0]}`)
        }
      }
    }
  } finally {
    await api.dispose()
  }
}

/**
 * Live mode: the stub partner is upserted; a real-provider partner is only VERIFIED (never written,
 * see `seedPartner`) and gets its PRO subscription. A rail that is not ready is reported, not fatal.
 */
async function ensureLivePartners(): Promise<void> {
  for (const rail of ALL_RAILS) {
    const readiness = railReadiness(rail)
    if (!readiness.ready) {
      console.warn(`[e2e] rail "${rail}" is SKIPPED (its project and its failure tests): ${readiness.reason}`)
      continue
    }
    await ensurePartners([railDriver(rail).partner])
  }
  if (RAILS.includes('mollie')) {
    const api = await mollieApiReachable()
    if (!api.ok) {
      throw new Error(
        `[e2e] The Mollie e2e partner (${PARTNERS.mollie.userId}) looks connected, but Mollie rejects its token ` +
          `(${api.reason}). Reconnect it: sign in to the partner app as ${PARTNERS.mollie.email} and connect at ` +
          `/account/payments — or run without the rail: E2E_RAILS=viva.`,
      )
    }
  }
  console.log(`[e2e] online rails of this run: ${READY_RAILS.join(', ')}`)
}

/**
 * The onboarding run (E2E_ONBOARDING=1): partner app only, no rails, no user app. Starts the fake
 * Mollie server and checks the partner app was booted with the overrides that point at it.
 */
async function onboardingSetup(): Promise<() => Promise<void>> {
  if (overlay('onboarding').MOLLIE_API_BASE_URL !== `${FAKE_MOLLIE_ORIGIN}/v2`) {
    throw new Error('[e2e] env/onboarding.env does not point MOLLIE_API_BASE_URL at the fake Mollie port')
  }
  await probe('partner', `${PARTNER_APP}/`, 'live')
  const swept = await sweep()
  if (swept.sites || swept.partners || swept.guests) console.log(`[e2e] swept leftovers of an earlier run: ${JSON.stringify(swept)}`)
  const fake = await startFakeMollie()
  console.log(`[e2e] fake Mollie listening on ${FAKE_MOLLIE_ORIGIN}`)
  return () => fake.close()
}

/**
 * E2E_TARGET=test: the apps are already deployed and the database is the shared Neon TEST one.
 * Nothing here boots anything, probes an X-E2E-Mode header (the deployed apps have none) or warms
 * routes; it checks that everything the run depends on is really there and says what is not.
 */
async function remoteSetup(): Promise<void> {
  console.log(`[e2e] TARGET test: user app ${USER_APP}, partner app ${PARTNER_APP}, shared TEST database`)

  // 1. Reachability (read-only GETs; 5xx or no answer aborts).
  const api = await request.newContext({ ignoreHTTPSErrors: false })
  try {
    for (const [name, url] of [['user', USER_APP], ['partner', PARTNER_APP]] as const) {
      try {
        const res = await api.get(`${url}/`, { maxRedirects: 3, timeout: 60_000 })
        if (res.status() >= 500) throw new Error(`HTTP ${res.status()}`)
      } catch (err) {
        throw new Error(`[e2e] the ${name} app of the test environment is not reachable at ${url}: ${(err as Error).message}`)
      }
    }
    // Informational: is the Viva checkout stub compiled in / enabled there? (Never used on this target.)
    const stub = await api.get(`${USER_APP}/payment/viva/stub?ref=1000000000000000`, { maxRedirects: 0, timeout: 30_000 }).catch(() => null)
    console.log(`[e2e] Viva stub page on the test environment answers HTTP ${stub?.status() ?? 'n/a'} (informational; the stub rail is not part of this run)`)
  } finally {
    await api.dispose()
  }

  // 2. The database answers and carries every migration of THIS checkout (a missing one means the
  //    environment was not promoted yet: the seeds would fail on a missing column).
  try {
    await prisma.$queryRaw`SELECT 1`
  } catch (err) {
    throw new Error(`[e2e] the TEST database is not reachable: ${(err as Error).message.split('\n')[0]}`)
  }
  const local = readdirSync(path.join(REPO_ROOT, 'packages', 'data', 'prisma', 'migrations'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
  const applied = new Set(
    (await prisma.$queryRaw<Array<{ migration_name: string }>>`SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL`).map(
      (r) => r.migration_name,
    ),
  )
  const missing = local.filter((m) => !applied.has(m))
  if (missing.length) {
    throw new Error(
      `[e2e] the TEST database lacks ${missing.length} migration(s) of this checkout (first: ${missing[0]}). ` +
        `Promote first (./promote-to-test.sh migrates it); the suite never migrates a shared database.`,
    )
  }

  // 3. Sweep leftovers of an earlier run (CONSERVATIVE: never invoices, never chain heads), then
  //    the persistent partners: demo (the `free` project) upserted, mollie / stripe only VERIFIED.
  const swept = await sweep()
  console.log(`[e2e] swept leftovers (conservative): ${JSON.stringify(swept)}`)
  await ensurePartners(['demo'])
  await ensureLivePartners()
  if (READY_RAILS.filter((r) => r !== 'viva').length === 0) {
    throw new Error('[e2e] neither the Mollie nor the Stripe e2e partner is connected in the TEST database — nothing to run (see the messages above).')
  }
  if (RAILS.includes('stripe')) {
    // The connected account belongs to the Stripe test platform of THIS checkout's key. The test
    // environment must use the same platform (assumption, verified here as far as we can).
    try {
      const account = await stripeClient().accounts.retrieve(await stripeAccountId())
      if (!account.charges_enabled) throw new Error('charges are not enabled')
    } catch (err) {
      throw new Error(`[e2e] the Stripe e2e partner's connected account cannot be retrieved with this checkout's platform key (${(err as Error).message.split('\n')[0]}) — is the test environment on a different Stripe platform?`)
    }
  }
}

export default async function globalSetup(_config: FullConfig): Promise<void | (() => Promise<void>)> {
  const mode = e2eMode()

  if (isRemote()) {
    await remoteSetup()
    await prisma.$disconnect()
    return
  }

  if (isOnboardingRun()) {
    await prisma.$queryRaw`SELECT 1`
    return onboardingSetup()
  }

  try {
    await prisma.$queryRaw`SELECT 1`
  } catch (err) {
    throw new Error(
      `[e2e] The dev database is not reachable (docker container sunbnb-postgres, localhost:5432/postgres): ` +
        (err as Error).message,
    )
  }

  await probe('user', `${USER_APP}/`, mode)
  await probe('partner', `${PARTNER_APP}/`, mode)

  const swept = await sweep()
  if (swept.sites || swept.restaurants || swept.guests || swept.invoices || swept.tokens) {
    console.log(`[e2e] swept leftovers of an earlier run: ${JSON.stringify(swept)}`)
  }
  if (mode === 'demo') {
    await ensurePartners(['demo'])
  } else {
    await ensureLivePartners()
  }
  clearOutbox()

  await warmUp(mode)
  await prisma.$disconnect()
}
