import type { Page } from '@playwright/test'
import {
  VIVA_EVENT,
  VIVA_REF,
  deliverWebhook,
  onStubCheckout,
  openStubCheckout,
  orderCodeOf,
  providerRefunded,
  stubFail,
  stubPay,
  tryStubPay,
} from './viva'

// One driver interface per online rail, so a failure test is written ONCE and takes the rail
// (track 036 P3). Today only the Viva stub has a driver; Mollie and Stripe (real test modes) add
// theirs here when their accounts exist — the specs under tests/failures/ loop over `RAILS`.
//
// `ref` is always the product's `paymentRef` (`vso_…`, `tr_…`, `stripe_cs_…`): the driver maps it
// to whatever the provider keys on.

export type Rail = 'viva'

/** The rails the `failures` project runs on. Add 'mollie' / 'stripe' with their drivers. */
export const RAILS: Rail[] = ['viva']

export interface HostedCheckout {
  /** The product's ref for this provider payment. */
  paymentRef: string
  /** What the provider charges (the amount on the hosted page), in EUR. */
  amount: number
}

export interface RailDriver {
  rail: Rail
  /** `seedSite({ provider })` / `PARTNERS[...]` key. */
  partner: 'viva'
  refPattern: RegExp
  refPrefix: string
  /** The ref inside a `checkoutUrl` returned by `POST /api/payment/create`. */
  refOfCheckoutUrl(checkoutUrl: string): string
  /** The browser was sent to the hosted page: read the payment. */
  onCheckout(page: Page): Promise<HostedCheckout>
  /** Open the hosted page of a payment (again). */
  open(page: Page, ref: string): Promise<void>
  /** Guest pays on the open hosted page. `returns: false` = the browser never comes back. */
  pay(page: Page, opts?: { returns?: boolean }): Promise<void>
  /** Guest's payment fails / is canceled on the open hosted page. */
  fail(page: Page, opts?: { returns?: boolean }): Promise<void>
  /**
   * Guest tries to pay on the open hosted page and never comes back. `false` = the provider no
   * longer lets this payment be paid (the product closed it). `true` = the provider says PAID.
   */
  tryPay(page: Page): Promise<boolean>
  /** Deliver the provider's event for this payment to the product's webhook; HTTP statuses. */
  deliver(
    ref: string,
    event: 'paid' | 'failed' | 'refunded',
    opts?: { times?: number; concurrent?: boolean },
  ): Promise<number[]>
  /**
   * Does the provider report the payment REFUNDED? Only for a ref NO payable holds any more
   * (an orphan) — see providers/viva.ts. `siteId` / `ownerUserId` are where a probe may live.
   */
  orphanRefunded(ref: string, siteId: string, ownerUserId: string): Promise<boolean>
}

const VIVA_EVENT_OF = { paid: VIVA_EVENT.paid, failed: VIVA_EVENT.failed, refunded: VIVA_EVENT.reversed } as const

const viva: RailDriver = {
  rail: 'viva',
  partner: 'viva',
  refPattern: VIVA_REF,
  refPrefix: 'vso_',
  refOfCheckoutUrl(checkoutUrl) {
    const code = /[?&]ref=(\d{10,20})/.exec(checkoutUrl)?.[1]
    if (!code) throw new Error(`not a Viva (stub) checkout URL: ${checkoutUrl}`)
    return `vso_${code}`
  },
  async onCheckout(page) {
    const c = await onStubCheckout(page)
    return { paymentRef: c.paymentRef, amount: c.amount }
  },
  open: (page, ref) => openStubCheckout(page, orderCodeOf(ref)),
  pay: (page, opts) => stubPay(page, opts),
  fail: (page, opts) => stubFail(page, opts),
  tryPay: (page) => tryStubPay(page),
  deliver: (ref, event, opts) => deliverWebhook(orderCodeOf(ref), VIVA_EVENT_OF[event], opts),
  orphanRefunded: (ref, siteId, ownerUserId) => providerRefunded(orderCodeOf(ref), siteId, ownerUserId),
}

export function railDriver(rail: Rail): RailDriver {
  switch (rail) {
    case 'viva':
      return viva
  }
}
