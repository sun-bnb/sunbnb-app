import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    include: ['app/**/*.test.ts', 'lib/**/*.test.ts', 'components/**/*.test.ts'],
    exclude: ['app/**/*.integration.test.ts'],
    coverage: {
      provider: 'istanbul',
      include: ['app/**/*.ts', 'lib/**/*.ts'],
      exclude: [
        'app/**/*.test.ts',
        'app/**/*.integration.test.ts',
        '**/__mocks__/**',
      ],
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Coverage floor — vitest fails `test:coverage` if overall unit coverage
      // drops below these. A coarse erosion guard (the coverage-contract is the
      // real per-export guarantee). Set just under the current level; raise them
      // deliberately as coverage grows. Unit-only (integration is not measured).
      thresholds: {
        lines: 82,
        statements: 81,
        functions: 76,
        branches: 75,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
      '@repo/data/PrismaCient': path.resolve(__dirname, '__mocks__/@repo/data/PrismaCient'),
      '@repo/data/password-reset': path.resolve(__dirname, '__mocks__/@repo/data/password-reset'),
      '@repo/data/rate-limit': path.resolve(__dirname, '__mocks__/@repo/data/rate-limit'),
      '@repo/data/reservation-status': path.resolve(__dirname, '../../packages/data/src/reservation-status'),
      // Pure model — real source (no prisma, like reservation-status); DB interpreter — mocked.
      // Pure ref-prefix vocabulary — real source (no prisma).
      '@repo/data/payment-refs': path.resolve(__dirname, '../../packages/data/src/payment-refs'),
      '@repo/data/payment-providers/availability': path.resolve(__dirname, '../../packages/data/src/payment-providers/availability'),
      '@repo/data/payment-providers/readiness': path.resolve(__dirname, '../../packages/data/src/payment-providers/readiness'),
      '@repo/data/payment-providers/selection': path.resolve(__dirname, '__mocks__/@repo/data/payment-providers-selection'),
      '@repo/data/reservation-machine': path.resolve(__dirname, '../../packages/data/src/reservation-machine'),
      '@repo/data/reservation-machine-apply': path.resolve(__dirname, '__mocks__/@repo/data/reservation-machine-apply'),
      '@repo/data/reservation-emails': path.resolve(__dirname, '__mocks__/@repo/data/reservation-emails'),
      '@repo/data/subscription': path.resolve(__dirname, '__mocks__/@repo/data/subscription'),
      '@repo/data/plan-gate': path.resolve(__dirname, '__mocks__/@repo/data/plan-gate'),
      '@repo/data/promotion-db': path.resolve(__dirname, '__mocks__/@repo/data/promotion-db'),
      '@repo/data/promotion': path.resolve(__dirname, '../../packages/data/src/promotion'),
      '@repo/data/seat-label': path.resolve(__dirname, '__mocks__/@repo/data/seat-label'),
      '@repo/data/seat-label-db': path.resolve(__dirname, '__mocks__/@repo/data/seat-label-db'),
      '@repo/data/unit': path.resolve(__dirname, '__mocks__/@repo/data/unit'),
      '@repo/data/reservations': path.resolve(__dirname, '__mocks__/@repo/data/reservations'),
      '@repo/data/refund': path.resolve(__dirname, '__mocks__/@repo/data/refund'),
      '@repo/data/reservation-payment': path.resolve(__dirname, '__mocks__/@repo/data/reservation-payment'),
      // Pure marker builders (no prisma) - real source.
      '@repo/data/collect-rollback': path.resolve(__dirname, '../../packages/data/src/collect-rollback'),
      '@repo/data/collect-sweep': path.resolve(__dirname, '__mocks__/@repo/data/collect-sweep'),
      '@repo/data/collect': path.resolve(__dirname, '__mocks__/@repo/data/collect'),
      '@repo/data/rental-payment': path.resolve(__dirname, '__mocks__/@repo/data/rental-payment'),
      '@repo/data/analytics': path.resolve(__dirname, '__mocks__/@repo/data/analytics'),
      '@repo/data/till': path.resolve(__dirname, '__mocks__/@repo/data/till'),
      '@repo/data/fiscal': path.resolve(__dirname, '__mocks__/@repo/data/fiscal'),
      '@repo/data/stripe': path.resolve(__dirname, '__mocks__/@repo/data/stripe'),
      '@repo/data/tab-payment': path.resolve(__dirname, '__mocks__/@repo/data/tab-payment'),
      '@repo/data/payment-abandon': path.resolve(__dirname, '__mocks__/@repo/data/payment-abandon'),
      '@repo/data/payment-confirm': path.resolve(__dirname, '__mocks__/@repo/data/payment-confirm'),
      '@repo/data/payment-provider-state': path.resolve(__dirname, '__mocks__/@repo/data/payment-provider-state'),
    },
  },
})
