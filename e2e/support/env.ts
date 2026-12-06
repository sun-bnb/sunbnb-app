import { readFileSync } from 'fs'
import path from 'path'

// Mode + overlay values shared by the config, global setup and the support helpers. The overlay
// files (e2e/env/<mode>.env) are the single source: the app processes `source` them, the test
// runner parses them here, so both sides agree on secrets and the outbox path.

export type E2EMode = 'demo' | 'live'

export const E2E_DIR = path.resolve(__dirname, '..')
export const REPO_ROOT = path.resolve(E2E_DIR, '..')
export const USER_APP = 'https://local.sunbnb.app:3002'
export const PARTNER_APP = 'https://local.sunbnb.app:3001'

export function e2eMode(): E2EMode {
  const mode = process.env.E2E_MODE ?? 'demo'
  if (mode !== 'demo' && mode !== 'live') {
    throw new Error(`E2E_MODE must be "demo" or "live" (got "${mode}")`)
  }
  return mode
}

/** `E2E_ONBOARDING=1` (live mode only): the provider-onboarding run — see env/onboarding.env. */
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
