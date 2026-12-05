import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  // Match Next's automatic JSX runtime so transformed .tsx (e.g. server
  // components returning JSX) don't need an explicit `import React`.
  // Vite 8 (vitest 4) transforms with oxc; the old `esbuild.jsx` key is ignored.
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: ['app/**/*.test.ts', 'store/**/*.test.ts', 'brands/**/*.test.ts'],
    exclude: ['app/**/*.integration.test.ts', 'store/**/*.integration.test.ts', 'brands/**/*.integration.test.ts'],
    coverage: {
      provider: 'istanbul',
      include: ['app/**/*.ts', 'brands/**/*.ts'],
      exclude: [
        'app/**/*.test.ts',
        'app/**/*.integration.test.ts',
        'app/test/**',
        '**/__mocks__/**',
      ],
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: './coverage',
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
      '@repo/data/PrismaCient': path.resolve(__dirname, '__mocks__/@repo/data/PrismaCient'),
      '@repo/data/payment': path.resolve(__dirname, '__mocks__/@repo/data/payment'),
      '@repo/data/reservation-status': path.resolve(__dirname, '../../packages/data/src/reservation-status'),
      // Pure model — real source (no prisma); DB interpreter — mocked (track 018).
      '@repo/data/reservation-machine': path.resolve(__dirname, '../../packages/data/src/reservation-machine'),
      '@repo/data/payment-refs': path.resolve(__dirname, '../../packages/data/src/payment-refs'),
      '@repo/data/reservation-machine-apply': path.resolve(__dirname, '__mocks__/@repo/data/reservation-machine-apply'),
      '@repo/data/reservation-emails': path.resolve(__dirname, '__mocks__/@repo/data/reservation-emails'),
      '@repo/data/rental-emails': path.resolve(__dirname, '__mocks__/@repo/data/rental-emails'),
      '@repo/data/env': path.resolve(__dirname, '__mocks__/@repo/data/env'),
      '@repo/data/password-reset': path.resolve(__dirname, '__mocks__/@repo/data/password-reset'),
      '@repo/data/rate-limit': path.resolve(__dirname, '__mocks__/@repo/data/rate-limit'),
      '@repo/data/preferences': path.resolve(__dirname, '__mocks__/@repo/data/preferences'),
      '@repo/data/device-claim': path.resolve(__dirname, '__mocks__/@repo/data/device-claim'),
      '@repo/data/reservations': path.resolve(__dirname, '__mocks__/@repo/data/reservations'),
      '@repo/data/reservation-payment': path.resolve(__dirname, '__mocks__/@repo/data/reservation-payment'),
      '@repo/data/plan-gate': path.resolve(__dirname, '__mocks__/@repo/data/plan-gate'),
      '@repo/data/guest-charge': path.resolve(__dirname, '__mocks__/@repo/data/guest-charge'),
      '@repo/data/guest-fee-refund': path.resolve(__dirname, '__mocks__/@repo/data/guest-fee-refund'),
      '@repo/data/payment-confirm': path.resolve(__dirname, '__mocks__/@repo/data/payment-confirm'),
      '@repo/data/payment-attempt': path.resolve(__dirname, '__mocks__/@repo/data/payment-attempt'),
      '@repo/data/payment-abandon': path.resolve(__dirname, '__mocks__/@repo/data/payment-abandon'),
      '@repo/data/payment-provider-state': path.resolve(__dirname, '__mocks__/@repo/data/payment-provider-state'),
      '@repo/data/rental-payment': path.resolve(__dirname, '__mocks__/@repo/data/rental-payment'),
    },
  },
})
