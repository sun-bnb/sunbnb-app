import { describe, it, expect } from 'vitest'
import {
  PROVIDER_AVAILABILITY,
  availabilityFor,
  availableProviders,
  PARKED_PROVIDERS,
  isParkedProvider,
  offeredProviders,
} from './availability'

describe('availability', () => {
  it('every entry has online + cardPresent', () => {
    for (const map of Object.values(PROVIDER_AVAILABILITY)) {
      for (const a of Object.values(map)) {
        expect(a.online).toBe(true)
        expect(['none', 'terminal-app', 'tap-to-pay']).toContain(a.cardPresent)
      }
    }
  })

  it('Spain: Mollie online without card-present, Stripe tap-to-pay; parked Viva is not offered', () => {
    expect(availabilityFor('mollie', 'ES')).toEqual({ online: true, cardPresent: 'none' })
    expect(availabilityFor('viva', 'ES')).toEqual({ online: false, cardPresent: 'none', note: 'not-available' })
    expect(availabilityFor('stripe', 'ES')).toMatchObject({ online: true, cardPresent: 'tap-to-pay' })
    expect(availableProviders('ES')).toEqual(['mollie', 'stripe'])
  })

  it('Mollie never offers in-person card payment (Tap to Pay is Stripe only)', () => {
    for (const a of Object.values(PROVIDER_AVAILABILITY.mollie)) expect(a.cardPresent).toBe('none')
    expect(availabilityFor('stripe', 'FI')).toMatchObject({ online: true, cardPresent: 'tap-to-pay' })
    expect(availabilityFor('mollie', 'FI').cardPresent).toBe('none')
  })

  it('Viva is parked: hidden and unselectable in every country, its data kept', () => {
    expect(PARKED_PROVIDERS).toEqual(['viva'])
    expect(isParkedProvider('viva')).toBe(true)
    expect(isParkedProvider('stripe')).toBe(false)
    expect(offeredProviders()).toEqual(['mollie', 'stripe'])
    for (const country of Object.keys(PROVIDER_AVAILABILITY.viva)) {
      expect(availabilityFor('viva', country).online).toBe(false)
      expect(availableProviders(country)).not.toContain('viva')
    }
  })

  it('country is case-insensitive', () => {
    expect(availabilityFor('stripe', 'es')).toEqual(availabilityFor('stripe', 'ES'))
    expect(availableProviders('es')).toEqual(availableProviders('ES'))
  })

  it('Mollie-only markets: Stripe not offered', () => {
    expect(availableProviders('IS')).toEqual(['mollie'])
    expect(availabilityFor('stripe', 'IS')).toEqual({ online: false, cardPresent: 'none', note: 'not-available' })
  })

  it('null / empty country → none, flagged country-unknown', () => {
    expect(availableProviders(null)).toEqual([])
    expect(availableProviders(undefined)).toEqual([])
    expect(availabilityFor('mollie', null)).toEqual({ online: false, cardPresent: 'none', note: 'country-unknown' })
  })

  it('unlisted country → none, not-available', () => {
    expect(availableProviders('US')).toEqual([])
    expect(availabilityFor('stripe', 'US').note).toBe('not-available')
  })
})
