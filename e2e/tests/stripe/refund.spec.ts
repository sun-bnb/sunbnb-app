import { refundSpecs } from '../online/refund'

// stripe / refund — on the real Stripe test mode. The tests are declared once, rail-generic, in
// tests/online/refund.ts (see tests/online/README.md).
refundSpecs('stripe')
