import { describe, it, expect } from 'vitest'
import { isOrderConfirmed } from './orderConfirmation'

describe('isOrderConfirmed', () => {
  it.each(['complete', 'accepted', 'preparing', 'ready', 'delivered', 'completed'])('confirms paid status %s', (s) => {
    expect(isOrderConfirmed(s)).toBe(true)
  })
  it.each(['payment_failed', 'pending', 'processing', 'canceled', 'rejected', 'discarded', 'refunded', '', null, undefined])(
    'does not confirm %s',
    (s) => {
      expect(isOrderConfirmed(s as string | null | undefined)).toBe(false)
    },
  )
})
