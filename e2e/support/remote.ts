import { expect, test } from '@playwright/test'
import { NO_OUTBOX, NO_WEBHOOK_DELIVERY, capabilities, isRemote } from './env'
import { prisma } from './prisma'
import type { RailDriver } from './providers/rail'

// The two things a spec does differently on the deployed test environment (E2E_TARGET=test):
// the suite cannot play the provider's webhook (the real provider delivers it, to a public URL
// whose signing secret the suite does not know) and cannot read the email outbox. Specs call
// these helpers instead of branching themselves, so every skipped assertion is named, once.

/** Record an assertion that cannot run on this target (shows in the report, never silently green). */
export function skipAssertion(what: string, why: string): void {
  try {
    test.info().annotations.push({ type: 'not-asserted', description: `${what} — ${why}` })
  } catch {
    // outside a test (global setup): nothing to annotate
  }
}

/** Wait this long for a duplicate / late real webhook to land before asserting "nothing changed". */
export const REAL_WEBHOOK_GRACE_MS = 8_000
const REAL_WEBHOOK_TIMEOUT_MS = 90_000

export interface WebhookOptions {
  times?: number
  /** Remote only: when has the real webhook had its effect? Default: an invoice carries the ref. */
  until?: () => Promise<boolean>
}

/**
 * The provider's `event` for `ref` reaches the product's webhook.
 *   local   the suite POSTs it (`driver.deliver`) `times` times and expects HTTP 200 each time.
 *   remote  the real provider delivers it: wait (long timeout) until its effect is visible, then
 *           give a duplicate / late delivery a grace period. `refunded` has no visible effect to
 *           wait for (the refund already settled the books), so it is only a grace period.
 */
export async function webhook(
  driver: RailDriver,
  ref: string,
  event: 'paid' | 'refunded',
  opts: WebhookOptions = {},
): Promise<void> {
  if (!isRemote()) {
    const times = opts.times ?? 1
    expect(await driver.deliver(ref, event, { times })).toEqual(Array.from({ length: times }, () => 200))
    return
  }
  if (event === 'paid') {
    const until = opts.until ?? (async () => (await prisma.invoice.count({ where: { paymentRef: ref } })) > 0)
    await expect
      .poll(until, { message: `the real ${driver.label} webhook confirms ${ref}`, timeout: REAL_WEBHOOK_TIMEOUT_MS, intervals: [1_000, 2_000, 3_000] })
      .toBe(true)
  }
  await new Promise((resolve) => setTimeout(resolve, REAL_WEBHOOK_GRACE_MS))
  skipAssertion(`HTTP 200 for ${opts.times && opts.times > 1 ? `${opts.times} duplicate ` : 'a '}${event} delivery`, NO_WEBHOOK_DELIVERY)
}

/** `true` when the spec may read the outbox; otherwise records the skipped assertion. */
export function outboxAvailable(what: string): boolean {
  if (capabilities().emailOutbox) return true
  skipAssertion(what, NO_OUTBOX)
  return false
}
