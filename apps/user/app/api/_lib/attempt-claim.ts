/**
 * Route glue for the `PaymentAttempt` claim (track 036 M1) used by the user app's inline Mollie
 * create routes (order, tab, table deposit). The data package's own creators answer a `busy`
 * claim themselves; these routes call the provider directly, so they share this answer.
 */
import { ATTEMPT_OPEN, waitForAttempt, type PaymentAttempt } from '@repo/data/payment-attempt'

/**
 * A LOSER of the claim wants the winner's answer: the same checkout URL + payment id (a double
 * click lands on ONE provider payment). While the winner is still creating we wait briefly, then
 * give up with 409 `in_progress`.
 */
export async function answerBusyClaim(busy: PaymentAttempt): Promise<Response> {
  const settled = busy.status === ATTEMPT_OPEN ? busy : await waitForAttempt(busy.id)
  if (settled?.status === ATTEMPT_OPEN && settled.ref && settled.checkoutUrl) {
    return Response.json({ checkoutUrl: settled.checkoutUrl, paymentId: settled.ref })
  }
  if (settled && settled.status !== 'creating') {
    return Response.json({ error: 'Failed to create payment' }, { status: 500 })
  }
  return Response.json({ error: 'Payment already in progress', reason: 'in_progress' }, { status: 409 })
}
