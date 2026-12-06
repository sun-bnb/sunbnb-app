import { defineConfig } from '@playwright/test'

// Self-tests of the harness itself (no apps, no providers; the LOCAL dev database only).
// `npm run e2e:selftest`
export default defineConfig({
  testDir: './selftest',
  workers: 1,
  timeout: 60_000,
  reporter: [['list']],
})
