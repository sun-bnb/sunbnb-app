import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const locale = vi.hoisted(() => ({ current: 'en' }))
vi.mock('next-intl', () => ({
  useLocale: () => locale.current,
  useTranslations: () => (key: string, v: Record<string, string>) => `${key}|${v.rating}|${v.count}`,
}))

import GoogleRatingLine from '@/components/site/GoogleRatingLine'

const PLACE = 'ChIJN1t_tDeuEmsRUsoyG83frY4'
const render = (loc: string, rating = 4.5, count = 1230, compact = false) => {
  locale.current = loc
  return renderToStaticMarkup(createElement(GoogleRatingLine, { placeId: PLACE, rating, count, compact }))
}
const text = (html: string) => html.replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, '')

describe('GoogleRatingLine', () => {
  it('formats en with a decimal point and grouped count', () => {
    expect(text(render('en'))).toBe('4.5(1,230)')
  })
  it('forces one decimal for whole ratings', () => {
    expect(text(render('en', 4, 12))).toBe('4.0(12)')
  })
  it('uses a decimal comma in es and fi', () => {
    expect(text(render('es', 4.2, 12))).toBe('4,2(12)')
    expect(text(render('fi', 4.2, 1230))).toContain('4,2')
  })
  it('links to the place on Google Maps in a new tab, with an accessible label', () => {
    const html = render('en')
    expect(html).toContain(`href="https://www.google.com/maps/place/?q=place_id:${PLACE}"`)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('aria-label="googleRatingLabel|4.5|1,230"')
    expect(html).toContain('aria-hidden="true"')
  })
  it('compact variant is smaller text', () => {
    expect(render('en', 4.5, 1, true)).toContain('text-xs')
    expect(render('en', 4.5, 1, false)).toContain('text-sm')
  })
})
