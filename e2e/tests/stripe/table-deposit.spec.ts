import { tableDepositSpecs } from '../online/table-deposit'

// stripe / table-deposit — on the real Stripe test mode. The tests are declared once, rail-generic, in
// tests/online/table-deposit.ts (see tests/online/README.md).
tableDepositSpecs('stripe')
