import { defineConfig, devices, type Project } from '@playwright/test'
import { e2eMode, e2eTarget, isOnboardingRun, PARTNER_APP, USER_APP, vivaIncluded } from './support/env'

// E2E layer for the Sunbnb apps (track 036). Manual / on-demand only — NOT wired into turbo, CI,
// the pre-push hook, or the promote/deploy scripts (see README.md).
//
// TWO MODES, run one after the other, never in one server process: `NEXT_PUBLIC_DEMO_MODE` is
// compile-time and short-circuits every payment provider, and Next 16 refuses a second `next dev`
// in the same app directory.
//
//   E2E_MODE=demo (default)  projects: smoke, demo, free, cash                       2 workers
//   E2E_MODE=live            projects: card-present (2) · mollie, stripe, failures (1) — plus viva with E2E_VIVA=1 (parked)
//   E2E_MODE=live E2E_ONBOARDING=1   project: onboarding (1) — partner app only, fake Mollie (npm run e2e:onboarding)
//
// A project is a directory under tests/<project>/ (smoke is the single tests/smoke.spec.ts). A
// project whose directory does not exist yet simply has no tests (`stripe` today). The online
// happy paths are declared once in tests/online/*.ts (no project collects that directory) and run
// per rail through the thin files in tests/viva/ and tests/mollie/; a real-provider rail whose
// partner is not connected skips itself (support/providers/rail.ts `railReadiness`). The legacy tests/layer-N/
// scaffolds (`test.fixme` placeholders, see LAYERS.md) belong to no project and are not run.
//
// A SECOND TARGET, E2E_TARGET=test (npm run e2e:test-env): the DEPLOYED test environment
// (test.sunbnb.app / partnertest.sunbnb.app) on the shared TEST database, real provider test modes,
// happy paths + refunds only. No webServer; projects are the `remote` set below (mollie, stripe
// without the failure baseline, plus free); failures / card-present / cash / demo / onboarding / viva
// do not exist there. The default target is `local` and behaves exactly as described above.
//
// Both apps are booted by Playwright with the mode's env overlay sourced on top of .env.local.
// Ports are fixed, so stop your dev servers first; `E2E_REUSE=1` reuses running servers instead —
// global setup then refuses them unless they report this run's mode (X-E2E-Mode header).

const mode = e2eMode()
if (e2eTarget() === 'test' && isOnboardingRun()) throw new Error('E2E_TARGET=test has no onboarding run')
const chrome = { ...devices['Desktop Chrome'], viewport: { width: 1100, height: 900 } }

const dir = (name: string, extra: Partial<Project> = {}): Project => ({
  name,
  testDir: `./tests/${name}`,
  use: chrome,
  ...extra,
})

const demoProjects: Project[] = [
  { name: 'smoke', testDir: './tests', testMatch: /smoke\.spec\.ts/, use: chrome },
  dir('demo'),
  dir('free'),
  dir('cash'),
]

// Real provider test modes: one worker (shared provider accounts, hosted pages), a retry for the
// hosted-page projects only — never for `failures`, where a retry would hide the bug.
const serial = { workers: 1, fullyParallel: false }
// Viva is parked (support/env.ts `vivaIncluded`): without E2E_VIVA=1 its project is not listed and
// its terminal specs are ignored; the Viva rail of the per-rail failure specs drops out of `RAILS`.
const viva = vivaIncluded()
const liveProjects: Project[] = [
  ...(viva ? [dir('viva')] : []),
  dir('card-present', viva ? {} : { testIgnore: /viva-terminal\.spec\.ts/ }),
  dir('mollie', { ...serial, retries: 1 }),
  dir('stripe', { ...serial, retries: 1 }),
  dir('failures', { ...serial, ...(viva ? {} : { testIgnore: /terminal-abandoned\.spec\.ts/ }) }),
]

// The onboarding run (E2E_MODE=live E2E_ONBOARDING=1) has ONE project against the partner app only;
// the Mollie host overrides (env/onboarding.env) are sourced for it alone — never in a rail run.
const onboarding = isOnboardingRun()
if (onboarding && mode !== 'live') throw new Error('E2E_ONBOARDING=1 needs E2E_MODE=live')
const onboardingProjects: Project[] = [dir('onboarding', { ...serial, retries: 0 })]

// The remote set: the happy paths and the refund leg of the two real rails, one worker (shared
// provider accounts, one shared database), generous timeouts (the providers deliver the webhooks).
// `failure-baseline` is a failure/duplicate-delivery spec and stays local.
const remote = e2eTarget() === 'test'
const remoteDir = (name: string): Project => ({
  name,
  testDir: `./tests/${name}`,
  testIgnore: /failure-baseline\.spec\.ts/,
  use: chrome,
  ...serial,
  retries: 1,
  timeout: 240_000,
})
const remoteProjects: Project[] = [remoteDir('mollie'), remoteDir('stripe'), dir('free', serial)]

const server = (app: 'user' | 'partner', url: string) => ({
  // `set -a` exports everything sourced: .env.local first, then the overlay, which wins.
  command: `bash -c "set -a; source .env.local; source ../../e2e/env/${mode}.env; ${
    onboarding && app === 'partner' ? 'source ../../e2e/env/onboarding.env; ' : ''
  }set +a; node server.js"`,
  cwd: `../apps/${app}`,
  url,
  ignoreHTTPSErrors: true, // mkcert
  reuseExistingServer: process.env.E2E_REUSE === '1',
  timeout: 180_000,
  stdout: 'ignore' as const,
  stderr: 'pipe' as const,
})

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: onboarding || remote ? 1 : 2, // the onboarding run shares ONE fake Mollie server: strictly serial
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',

  use: {
    baseURL: USER_APP,
    locale: 'en-US', // specs assert the English copy (next-intl follows Accept-Language)
    ignoreHTTPSErrors: true, // mkcert
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },

  projects: remote ? remoteProjects : onboarding ? onboardingProjects : mode === 'demo' ? demoProjects : liveProjects,

  // The test environment is already deployed: nothing to boot.
  webServer: remote
    ? undefined
    : onboarding
      ? [server('partner', PARTNER_APP)]
      : [server('user', USER_APP), server('partner', PARTNER_APP)],
})
