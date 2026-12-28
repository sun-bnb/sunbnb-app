import { describe, expect, it } from 'vitest'
import { parseAcceptLanguage, resolveLocale } from './resolve-locale'

describe('resolveLocale', () => {
  it('prefers a supported NEXT_LOCALE cookie over Accept-Language', () => {
    expect(resolveLocale('fi', 'es-ES,es;q=0.9')).toBe('fi')
  })

  it('ignores an unsupported cookie value and falls through to Accept-Language', () => {
    expect(resolveLocale('de', 'es-ES,es;q=0.9')).toBe('es')
    expect(resolveLocale('../etc', 'fi')).toBe('fi')
  })

  it('takes the first supported language by q-value, matching on the primary subtag', () => {
    expect(resolveLocale(undefined, 'de-DE,de;q=0.9,fi-FI;q=0.8,es;q=0.7')).toBe('fi')
    expect(resolveLocale(undefined, 'es;q=0.5,fi;q=0.9')).toBe('fi')
  })

  it('falls back to English when nothing matches or nothing is sent', () => {
    expect(resolveLocale(undefined, 'de-DE,de;q=0.9')).toBe('en')
    expect(resolveLocale(undefined, null)).toBe('en')
    expect(resolveLocale(null, '')).toBe('en')
  })
})

describe('parseAcceptLanguage', () => {
  it('sorts by q, defaulting a missing q to 1', () => {
    expect(parseAcceptLanguage('en;q=0.8,fi,es;q=0.9')).toEqual([
      { language: 'fi', q: 1 },
      { language: 'es', q: 0.9 },
      { language: 'en', q: 0.8 },
    ])
  })
})
