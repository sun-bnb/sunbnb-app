import { failureBaselineSpecs } from '../online/failure-baseline'

// stripe / failure-baseline — on the real Stripe test mode. The tests are declared once, rail-generic, in
// tests/online/failure-baseline.ts (see tests/online/README.md).
failureBaselineSpecs('stripe')
