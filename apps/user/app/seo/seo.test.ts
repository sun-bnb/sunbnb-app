import { describe, it, expect } from 'vitest'
import { isIndexable, getSiteUrl, venuePath } from './site-url'
import { buildRobots } from '../robots'
import { buildSitemapEntries } from './sitemap-entries'
import { buildFaqJsonLd } from './faq-jsonld'
import {
  buildLocalBusinessJsonLd,
  buildBreadcrumbJsonLd,
  openingHoursSpecification,
  serializeJsonLd,
} from './venue-jsonld'

const PROD = { NEXT_PUBLIC_APP_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://sunbnb.app' }
const TEST = { NEXT_PUBLIC_APP_ENV: 'preview', NEXT_PUBLIC_APP_URL: 'https://test.sunbnb.app' }

describe('isIndexable', () => {
  it('is true only for production env on the production host', () => {
    expect(isIndexable(PROD)).toBe(true)
    expect(isIndexable({ ...PROD, NEXT_PUBLIC_APP_URL: 'https://www.sunbnb.app' })).toBe(true)
  })
  it('is false for test, previews, local and misconfiguration', () => {
    expect(isIndexable(TEST)).toBe(false)
    expect(isIndexable({ NEXT_PUBLIC_APP_ENV: 'preview', NEXT_PUBLIC_APP_URL: 'https://sunbnb.app' })).toBe(false)
    expect(isIndexable({ NEXT_PUBLIC_APP_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://test.sunbnb.app' })).toBe(false)
    expect(isIndexable({ NEXT_PUBLIC_APP_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://sunbnb.app.evil.com' })).toBe(false)
    expect(isIndexable({ NEXT_PUBLIC_APP_ENV: 'production' })).toBe(false)
    expect(isIndexable({ NEXT_PUBLIC_APP_ENV: 'development', NEXT_PUBLIC_APP_URL: 'https://local.sunbnb.app:3002' })).toBe(false)
    expect(isIndexable({})).toBe(false)
  })
  it('getSiteUrl is the canonical origin in prod, the own origin elsewhere', () => {
    expect(getSiteUrl({ ...PROD, NEXT_PUBLIC_APP_URL: 'https://www.sunbnb.app' })).toBe('https://sunbnb.app')
    expect(getSiteUrl(TEST)).toBe('https://test.sunbnb.app')
  })
})

describe('buildRobots', () => {
  it('production allows / , disallows private paths and points at the sitemap', () => {
    const r = buildRobots(PROD)
    expect(r.sitemap).toBe('https://sunbnb.app/sitemap.xml')
    const rule = (r.rules as { allow?: string; disallow?: string[] }[])[0]!
    expect(rule.allow).toBe('/')
    expect(rule.disallow).toEqual(expect.arrayContaining(['/api/', '/account', '/payment', '/q/', '/sites/*/pos', '/sites/*/dine']))
  })
  it('non-production blocks everything and advertises no sitemap', () => {
    const r = buildRobots(TEST)
    expect(r.rules).toEqual([{ userAgent: '*', disallow: '/' }])
    expect(r.sitemap).toBeUndefined()
  })
})

describe('buildSitemapEntries', () => {
  const d = new Date('2026-01-01T00:00:00Z')
  const urls = (e: { url: string }[]) => e.map((x) => x.url)

  it('lists the static pages and venues at /sites/{slug || id}', () => {
    const e = buildSitemapEntries('https://sunbnb.app', [
      { id: 'a1', slug: 'playa-uno', updatedAt: d },
      { id: 'b2', slug: null, updatedAt: d },
      { id: 'c3', slug: '  ', updatedAt: d },
    ])
    expect(urls(e)).toEqual([
      'https://sunbnb.app',
      'https://sunbnb.app/sites',
      'https://sunbnb.app/faq',
      'https://sunbnb.app/contact',
      'https://sunbnb.app/tos',
      'https://sunbnb.app/privacy',
      'https://sunbnb.app/cancellation-policy',
      'https://sunbnb.app/sites/playa-uno',
      'https://sunbnb.app/sites/b2',
      'https://sunbnb.app/sites/c3',
    ])
    expect(e.find((x) => x.url.endsWith('playa-uno'))?.lastModified).toBe(d)
  })
  it('never lists a venue under /s/ and never lists one URL twice (shared slug falls back to ids)', () => {
    const e = buildSitemapEntries('https://sunbnb.app', [
      { id: 'a1', slug: 'dup', updatedAt: d },
      { id: 'b2', slug: 'dup', updatedAt: d },
    ])
    const u = urls(e)
    expect(u.some((x) => x.includes('/s/'))).toBe(false)
    expect(u).toContain('https://sunbnb.app/sites/a1')
    expect(u).toContain('https://sunbnb.app/sites/b2')
    expect(new Set(u).size).toBe(u.length)
  })
  it('venuePath encodes the key', () => {
    expect(venuePath({ id: 'x', slug: 'a b/c' })).toBe('/sites/a%20b%2Fc')
  })
})

describe('venue JSON-LD', () => {
  const t = (s: string) => new Date(`2000-01-01T${s}:00.000Z`)
  const base = { name: 'Playa Uno', url: 'https://sunbnb.app/sites/playa-uno' }

  it('maps working-hour rows to schema.org specs; absent days are simply not listed', () => {
    const spec = openingHoursSpecification([
      { day: 7, openTime: t('10:00'), closeTime: t('18:30') },
      { day: 1, openTime: t('09:00'), closeTime: t('19:00') },
    ])
    expect(spec).toEqual([
      { '@type': 'OpeningHoursSpecification', dayOfWeek: 'Monday', opens: '09:00', closes: '19:00' },
      { '@type': 'OpeningHoursSpecification', dayOfWeek: 'Sunday', opens: '10:00', closes: '18:30' },
    ])
  })
  it('builds LocalBusiness with geo and price, and never an address or aggregateRating', () => {
    const ld = buildLocalBusinessJsonLd({
      ...base, description: 'Nice', image: 'https://img/x.jpg', locationLat: '39.85', locationLng: '3.12',
      price: 12, workingHours: [{ day: 2, openTime: t('09:00'), closeTime: t('19:00') }],
    }) as Record<string, unknown>
    expect(ld['@type']).toBe('LocalBusiness')
    expect(ld.geo).toEqual({ '@type': 'GeoCoordinates', latitude: 39.85, longitude: 3.12 })
    expect(ld.priceRange).toBe('€12.00')
    expect(ld).not.toHaveProperty('aggregateRating')
    expect(ld).not.toHaveProperty('review')
    expect(ld).not.toHaveProperty('address')
  })
  it('emits a PostalAddress only for a complete address', () => {
    const full = { street: ' Carrer Mar 1 ', postalCode: '07400', city: 'Alcúdia', country: 'ES' }
    expect(buildLocalBusinessJsonLd({ ...base, address: full })).toMatchObject({
      address: { '@type': 'PostalAddress', streetAddress: 'Carrer Mar 1', addressLocality: 'Alcúdia', postalCode: '07400', addressCountry: 'ES' },
    })
    expect(buildLocalBusinessJsonLd({ ...base, address: { ...full, postalCode: null } })).toHaveProperty('address.addressLocality')
    expect(buildLocalBusinessJsonLd({ ...base, address: { ...full, postalCode: null } })).not.toHaveProperty('address.postalCode')
    // no country, unknown country, no city, no street, null -> no address at all
    for (const a of [{ ...full, country: null }, { ...full, country: 'XX' }, { ...full, city: ' ' }, { ...full, street: '' }, null]) {
      expect(buildLocalBusinessJsonLd({ ...base, address: a })).not.toHaveProperty('address')
    }
  })
  it('image is a string for one URL and an array for several', () => {
    expect(buildLocalBusinessJsonLd({ ...base, image: ['a.jpg'] }).image).toBe('a.jpg')
    expect(buildLocalBusinessJsonLd({ ...base, image: ['a.jpg', 'b.jpg'] }).image).toEqual(['a.jpg', 'b.jpg'])
    expect(buildLocalBusinessJsonLd({ ...base, image: [] })).not.toHaveProperty('image')
    expect(buildLocalBusinessJsonLd({ ...base, image: 'x.jpg' }).image).toBe('x.jpg')
  })
  it('omits fields it does not have', () => {
    const ld = buildLocalBusinessJsonLd({
      ...base, description: ' ', image: null, locationLat: '0', locationLng: '0', price: null, workingHours: [],
    }) as Record<string, unknown>
    for (const k of ['description', 'image', 'geo', 'openingHoursSpecification', 'priceRange']) {
      expect(ld).not.toHaveProperty(k)
    }
    expect(buildLocalBusinessJsonLd({ ...base, locationLat: 'abc', locationLng: '1' })).not.toHaveProperty('geo')
  })
  it('breadcrumbs go Home > Beaches > venue', () => {
    const b = buildBreadcrumbJsonLd('https://sunbnb.app', base) as { itemListElement: { item: string; position: number }[] }
    expect(b.itemListElement.map((i) => i.item)).toEqual([
      'https://sunbnb.app', 'https://sunbnb.app/sites', base.url,
    ])
  })
  it('escapes < so partner text cannot close the script tag', () => {
    const out = serializeJsonLd(buildLocalBusinessJsonLd({ ...base, description: '</script><script>alert(1)</script>' }))
    expect(out).not.toContain('<')
    expect(JSON.parse(out).description).toBe('</script><script>alert(1)</script>')
  })
})

describe('FAQPage JSON-LD', () => {
  it('maps each question/answer pair to a schema.org Question', () => {
    const ld = buildFaqJsonLd([
      { question: ' Do I need an account? ', answer: 'No.' },
      { question: 'What do I pay?', answer: 'The venue price plus the service fee.' },
    ])
    expect(ld['@type']).toBe('FAQPage')
    expect(ld.mainEntity).toEqual([
      { '@type': 'Question', name: 'Do I need an account?', acceptedAnswer: { '@type': 'Answer', text: 'No.' } },
      { '@type': 'Question', name: 'What do I pay?', acceptedAnswer: { '@type': 'Answer', text: 'The venue price plus the service fee.' } },
    ])
  })
  it('drops entries with an empty question or answer (never publishes a hollow Question)', () => {
    const ld = buildFaqJsonLd([
      { question: 'Q', answer: '  ' },
      { question: '', answer: 'A' },
      { question: 'Q2', answer: 'A2' },
    ])
    expect(ld.mainEntity.map((q) => q.name)).toEqual(['Q2'])
  })
  it('serialises with < escaped so answer text cannot close the script tag', () => {
    const out = serializeJsonLd(buildFaqJsonLd([{ question: 'Q', answer: 'a </script><b>' }]))
    expect(out).not.toContain('<')
    expect(JSON.parse(out).mainEntity[0].acceptedAnswer.text).toBe('a </script><b>')
  })
})
