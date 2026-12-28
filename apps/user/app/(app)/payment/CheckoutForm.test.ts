import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import en from '@/messages/en.json'

const { quoteMock } = vi.hoisted(() => ({ quoteMock: vi.fn() }))

vi.mock('@/components/booking/use-guest-fee', () => ({ useGuestFeeQuote: quoteMock }))
vi.mock('@/app/analytics/track', () => ({ trackBeginCheckout: vi.fn() }))
vi.mock('@/app/analytics/reservation', () => ({ reservationFunnelInput: vi.fn() }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => {
    const msg = (en.Payment as Record<string, string>)[key] ?? key
    if (!values) return msg
    return msg
      .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_m, k, one, other) =>
        String(values[k] === 1 ? one : other).replace('#', String(values[k])),
      )
      .replace(/\{(\w+)\}/g, (_m, k) => String(values[k]))
  },
}))

import CheckoutForm from './CheckoutForm'

const reservation = {
  id: 'r1',
  status: 'processing',
  type: 'days',
  from: new Date('2026-12-06T00:00:00'),
  to: new Date('2026-12-06T00:00:00'),
  paymentAmount: 20,
  site: { id: 's1', name: 'Playa Azul' },
  items: [{ id: 'i1', number: 10101, seatLabel: '1-101-1' }],
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

// The QR / POS pay steps render this same form with no extra price block of their own.
describe('CheckoutForm (shared pay step incl. QR/POS)', () => {
  beforeEach(() => quoteMock.mockReset())

  it('shows the full summary and the amount to pay exactly once, fee included', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0.49, guestTotal: 20.49 })
    const out = text(renderToStaticMarkup(createElement(CheckoutForm, { reservation: reservation as never, completeUrl: undefined })))
    expect(out).toContain('Playa Azul')
    expect(out).toContain('Sun, 6 Dec 2026')
    expect(out).toContain('1 sunbed')
    expect(out).toContain('1-1-1-1')
    expect(out).toContain('Sunbnb service fee 0.49 €')
    expect(out).toContain('Total 20.49 €')
    // No second, large price: the total amount appears once, and never the venue price alone as the total.
    expect(out.match(/20\.49 €/g)).toHaveLength(1)
    expect(out).not.toContain('Total 20.00 €')
    expect(out).toContain('Pay now')
  })
})
