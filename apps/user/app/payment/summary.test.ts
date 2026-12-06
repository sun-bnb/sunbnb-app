import { describe, it, expect } from 'vitest'
import { formatEuro, formatStay, isSameDay, stayDays, sunbedLabels } from './summary'

describe('stayDays', () => {
  it('counts a same-day booking as one day', () => {
    expect(stayDays('2026-12-06T00:00:00', '2026-12-06T00:00:00')).toBe(1)
  })
  it('is inclusive of both ends', () => {
    expect(stayDays('2026-12-06T00:00:00', '2026-12-08T00:00:00')).toBe(3)
  })
  it('ignores time of day', () => {
    expect(stayDays('2026-12-06T22:00:00', '2026-12-07T01:00:00')).toBe(2)
  })
  it('is null for missing or invalid dates', () => {
    expect(stayDays(undefined, '2026-12-06')).toBeNull()
    expect(stayDays('nope', '2026-12-06')).toBeNull()
  })
})

describe('formatStay', () => {
  it('prints one date when from and to are the same day', () => {
    expect(formatStay('2026-12-06T00:00:00', '2026-12-06T00:00:00')).toBe('Sun, 6 Dec 2026')
  })
  it('prints a range otherwise', () => {
    expect(formatStay('2026-12-06T00:00:00', '2026-12-08T00:00:00')).toBe('Sun, 6 Dec 2026 – Tue, 8 Dec 2026')
  })
  it('falls back to the start date when the end is missing', () => {
    expect(formatStay('2026-12-06T00:00:00', null)).toBe('Sun, 6 Dec 2026')
  })
  it('is empty without a valid start', () => {
    expect(formatStay(undefined, '2026-12-06')).toBe('')
  })
  it('isSameDay is false for different days', () => {
    expect(isSameDay('2026-12-06', '2026-12-07')).toBe(false)
  })
})

describe('sunbedLabels', () => {
  it('uses the structured seatLabel, unpacked by formatSeatId', () => {
    expect(sunbedLabels([{ number: 10101, seatLabel: '1-101-1' }])).toEqual(['1-1-1-1'])
  })
  it('falls back to the zero-padded number without a label', () => {
    expect(sunbedLabels([{ number: 7, seatLabel: null }])).toEqual(['0007'])
  })
  it('is empty when items are missing', () => {
    expect(sunbedLabels(undefined)).toEqual([])
    expect(sunbedLabels(null)).toEqual([])
  })
})

describe('formatEuro', () => {
  it('always shows two decimals and the euro sign', () => {
    expect(formatEuro(20)).toBe('20.00 €')
    expect(formatEuro(20.49)).toBe('20.49 €')
  })
})
