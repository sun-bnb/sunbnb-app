import { fnbOrderSpecs } from '../online/fnb-order'

// stripe / fnb-order — on the real Stripe test mode. The tests are declared once, rail-generic, in
// tests/online/fnb-order.ts (see tests/online/README.md).
fnbOrderSpecs('stripe')
