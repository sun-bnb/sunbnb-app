import { readFileSync } from 'fs'
import path from 'path'

// Mode + overlay values shared by the config, global setup and the support helpers. The overlay
// files (e2e/env/<mode>.env) are the single source: the app processes `source` them, the test
// runner parses them here, so both sides agree on secrets and the outbox path.

export type E2EMode = 'demo' | 'live'

export const E2E_DIR = path.resolve(__dirname, '..')
export const REPO_ROOT = path.resolve(E2E_DIR, '..')
// ─── Target: where the suite runs ────────────────────────────────────────────
// `E2E_TARGET=local` (default): the developer's machine — dev DB in docker, both apps booted by
// Playwright, the suite plays the provider webhooks and reads the email outbox.
// `E2E_TARGET=test`: the DEPLOYED test environment (test.sunbnb.app + partnertest.sunbnb.app) on
// the shared Neon TEST database, with the providers' real test modes — happy paths + refunds only.

export type E2ETarget = 'local' | 'test'

export function e2eTarget(): E2ETarget {
  const target = process.env.E2E_TARGET ?? 'local'
  if (target !== 'local' && target !== 'test') {
    throw new Error(`E2E_TARGET must be "local" or "test" (got "${target}")`)
  }
  return target
}
export const isRemote = (): boolean => e2eTarget() === 'test'

// Hostnames of our own apps (no secrets). Overridable for a preview deployment.
export const USER_APP = isRemote()
  ? (process.env.E2E_USER_URL ?? 'https://test.sunbnb.app')
  : 'https://local.sunbnb.app:3002'
export const PARTNER_APP = isRemote()
  ? (process.env.E2E_PARTNER_URL ?? 'https://partnertest.sunbnb.app')
  : 'https://local.sunbnb.app:3001'

/** What the target lets the suite do. A spec that needs a missing capability skips with a reason. */
export interface Capabilities {
  /** The suite POSTs the provider's webhook itself (local: providers cannot reach `local.sunbnb.app`). */
  selfDeliverWebhooks: boolean
  /** Emails land in a JSONL outbox the suite reads (local only; the deployed apps send through Resend). */
  emailOutbox: boolean
  /** The suite may trigger the reconcile / cleanup crons (they are global jobs on a shared DB). */
  canRunCrons: boolean
  /** The in-repo Viva checkout stub is on (its order store lives in the app process; VIVA_MODE there is unknown). */
  stubAvailable: boolean
  /** The suite may rewrite invoices / rewind the VERI*FACTU chain heads when sweeping. */
  mayDeleteInvoices: boolean
}

export function capabilities(): Capabilities {
  const remote = isRemote()
  return {
    selfDeliverWebhooks: !remote,
    emailOutbox: !remote,
    canRunCrons: !remote,
    stubAvailable: !remote,
    mayDeleteInvoices: !remote,
  }
}

/** Why a capability is missing on the current target — one line for `test.skip` / annotations. */
export const NO_WEBHOOK_DELIVERY = 'the real provider delivers the webhook to the test environment; the suite cannot play (or sign) one there'
export const NO_OUTBOX = 'the test environment sends email through Resend: there is no outbox to read'

/** The database the suite seeds, asserts and sweeps. NEVER printed. */
export function databaseUrl(): string {
  if (!isRemote()) return 'postgres://postgres:sunbnb@localhost:5432/postgres'
  const text = readFileSync(path.join(REPO_ROOT, 'packages', 'data', '.env.local'), 'utf8')
  const read = (key: string): string | undefined => {
    const line = text.split('\n').find((l) => new RegExp(`^(export )?${key}=`).test(l.trim()))
    return line?.trim().replace(/^(export )?[A-Z_]+=/, '').replace(/^["']|["']$/g, '')
  }
  const url = read('POSTGRES_URL_TEST')
  if (!url) throw new Error('[e2e] E2E_TARGET=test needs POSTGRES_URL_TEST in packages/data/.env.local')
  const host = (u: string) => new URL(u).host
  for (const other of ['POSTGRES_URL_PRODUCTION', 'POSTGRES_URL']) {
    const o = read(other)
    if (o && host(o) === host(url) && new URL(o).pathname === new URL(url).pathname) {
      throw new Error(`[e2e] POSTGRES_URL_TEST points at the same database as ${other}: refusing to run`)
    }
  }
  return url
}

export function e2eMode(): E2EMode {
  // The test environment runs the real providers: always "live" (a demo-mode build there is a probe failure).
  if (isRemote()) {
    if (process.env.E2E_MODE === 'demo') throw new Error('E2E_TARGET=test cannot run E2E_MODE=demo')
    return 'live'
  }
  const mode = process.env.E2E_MODE ?? 'demo'
  if (mode !== 'demo' && mode !== 'live') {
    throw new Error(`E2E_MODE must be "demo" or "live" (got "${mode}")`)
  }
  return mode
}

/** `E2E_ONBOARDING=1` (live mode only): the provider-onboarding run — see env/onboarding.env. */
/**
 * Viva is PARKED as a product (founder 2026-12-08, `PARKED_PROVIDERS` in @repo/data), so its e2e
 * tests are excluded by default: the `viva` project, the Viva Cloud Terminal specs and the Viva
 * rail of the failure specs. The tests stay in the repo; `E2E_VIVA=1` runs them again (the stub
 * rail still works — seeds write `Site.paymentProvider = 'viva'` directly).
 */
export const VIVA_PARKED_REASON = 'Viva is parked (2026-12-08): its e2e tests are excluded — run them with E2E_VIVA=1'
export function vivaIncluded(): boolean {
  return process.env.E2E_VIVA === '1'
}

export function isOnboardingRun(): boolean {
  return process.env.E2E_ONBOARDING === '1'
}

/** KEY=value lines of e2e/env/<mode>.env (comments and blanks skipped; no shell expansion). */
export function overlay(mode: E2EMode | 'onboarding' = e2eMode()): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of readFileSync(path.join(E2E_DIR, 'env', `${mode}.env`), 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 1) continue
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
  }
  return out
}

/** Absolute path of the email outbox both apps append to (relative values resolve from apps/<app>). */
export function outboxFile(mode: E2EMode = e2eMode()): string {
  const value = overlay(mode).EMAIL_OUTBOX_FILE
  if (!value) throw new Error(`e2e/env/${mode}.env does not set EMAIL_OUTBOX_FILE`)
  return path.resolve(REPO_ROOT, 'apps', 'user', value)
}
