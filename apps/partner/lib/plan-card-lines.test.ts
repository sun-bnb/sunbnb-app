import { describe, it, expect } from 'vitest'
import { PRICING_TIERS } from '@repo/data/pricing-tiers'
import { planCard, euros } from './plan-card-lines'

// Echo the key and its values so the test sees which copy a card asks for.
const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key

describe('planCard guest service fee lines', () => {
  it('shows "no fee on your sales" with the guest-paid fee interpolated from PRICING_TIERS', () => {
    const card = planCard('PRO', t)
    const fee = PRICING_TIERS.PRO.perSaleFee
    expect(fee).not.toBeNull()
    expect(card.headline).toBe(euros(PRICING_TIERS.PRO.monthlyPrice))
    expect(card.feeLine).toBe('noFee')
    expect(card.feeNote).toBe(`feeNote:${JSON.stringify({ fee: euros(fee as number) })}`)
  })

  it('leaves the quote-only card without fee lines', () => {
    const quote = (Object.keys(PRICING_TIERS) as (keyof typeof PRICING_TIERS)[]).find((k) => PRICING_TIERS[k].quoteOnly)
    if (!quote) return
    const card = planCard(quote, t)
    expect(card.feeLine).toBeNull()
    expect(card.feeNote).toBeNull()
  })
})
