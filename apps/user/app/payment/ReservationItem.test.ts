import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import en from '../../messages/en.json'

const { quoteMock } = vi.hoisted(() => ({ quoteMock: vi.fn() }))

vi.mock('@/components/booking/use-guest-fee', () => ({ useGuestFeeQuote: quoteMock }))
vi.mock('next-intl', () => {
  return {
    useTranslations: () => (key: string, values?: Record<string, unknown>) => {
      const msg = (en.Payment as Record<string, string>)[key] ?? key
      if (!values) return msg
      // Minimal ICU: plural(one|other) + {name} substitution — enough for the keys used here.
      return msg
        .replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_m, k, one, other) =>
          String(values[k] === 1 ? one : other).replace('#', String(values[k])),
        )
        .replace(/\{(\w+)\}/g, (_m, k) => String(values[k]))
    },
  }
})

import ReservationItem, { PaySummary, ReservationTotals } from './ReservationItem'

const base = {
  id: 'r1',
  userId: 'u1',
  status: 'processing',
  type: 'days',
  from: new Date('2026-12-06T00:00:00'),
  to: new Date('2026-12-06T00:00:00'),
  paymentAmount: 20,
  site: { id: 's1', name: 'Playa Azul' },
  items: [
    { id: 'i1', number: 10101, seatLabel: '1-101-1' },
    { id: 'i2', number: 10102, seatLabel: '1-101-2' },
  ],
}
const render = (el: React.ReactElement) => renderToStaticMarkup(el)
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('ReservationItem (pay-step summary)', () => {
  beforeEach(() => quoteMock.mockReset())

  it('names the venue, the single day, the day count and the sunbeds', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0.49, guestTotal: 20.49 })
    const out = text(render(createElement(ReservationItem, { reservation: base as never })))
    expect(out).toContain('Playa Azul')
    expect(out).toContain('Sun, 6 Dec 2026')
    expect(out).not.toContain('Sun, 6 Dec 2026 – ')
    expect(out).toContain('1 day')
    expect(out).toContain('2 sunbeds')
    expect(out).toContain('1-1-1-1, 1-1-1-2')
  })

  it('shows a range and the day count for a multi-day stay', () => {
    quoteMock.mockReturnValue(null)
    const r = { ...base, to: new Date('2026-12-08T00:00:00') }
    const out = text(render(createElement(ReservationItem, { reservation: r as never })))
    expect(out).toContain('Sun, 6 Dec 2026 – Tue, 8 Dec 2026')
    expect(out).toContain('3 days')
  })

  it('renders fee rows as a description list: subtotal explanation, fee, emphasised total', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0.49, guestTotal: 20.49 })
    const html = render(createElement(ReservationItem, { reservation: base as never }))
    expect(html).toContain('<dl')
    const out = text(html)
    expect(out).toContain('2 sunbeds × 1 day 20.00 €')
    expect(out).toContain('Sunbnb service fee 0.49 €')
    expect(out).toContain('Total 20.49 €')
  })

  it('shows only the total when the fee is 0', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0, guestTotal: 20 })
    const out = text(render(createElement(ReservationItem, { reservation: base as never })))
    expect(out).toContain('Total 20.00 €')
    expect(out).not.toContain('Sunbnb service fee')
    expect(out).not.toContain('×')
  })

  it('legacy payable without a quote shows the venue amount as the total', () => {
    quoteMock.mockReturnValue(null)
    const out = text(render(createElement(ReservationItem, { reservation: base as never })))
    expect(out).toContain('Total 20.00 €')
    expect(out).not.toContain('Sunbnb service fee')
  })

  it('degrades without a venue name, items or dates', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0.49, guestTotal: 20.49 })
    const r = { ...base, site: { id: 's1' }, items: null, from: undefined, to: undefined }
    const html = render(createElement(ReservationItem, { reservation: r as never }))
    expect(html).not.toContain('<h2')
    const out = text(html)
    expect(out).toContain('Subtotal 20.00 €')
    expect(out).toContain('Total 20.49 €')
    expect(out).not.toContain('Sunbeds')
  })

  it('ReservationTotals and the preview path render the price rows without details', () => {
    quoteMock.mockReturnValue({ venueAmount: 20, fee: 0.49, guestTotal: 20.49 })
    const totals = text(render(createElement(ReservationTotals, { reservation: base as never })))
    expect(totals).toContain('Total 20.49 €')
    expect(totals).not.toContain('Playa Azul')

    const preview = text(
      render(createElement(PaySummary, { reservation: base as never, preview: createElement('div', null, 'SEAT NUMBER: 1-1-1-1') })),
    )
    expect(preview).toContain('SEAT NUMBER: 1-1-1-1')
    expect(preview).toContain('Total 20.49 €')
    expect(preview).not.toContain('Playa Azul')
  })
})
