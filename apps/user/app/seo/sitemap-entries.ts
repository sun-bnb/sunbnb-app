import type { MetadataRoute } from 'next'
import { venuePath } from './site-url'

export type SitemapVenue = { id: string; slug: string | null; updatedAt: Date }

/** Static, always-public pages. */
export const STATIC_PATHS = ['/', '/sites', '/faq', '/contact', '/tos', '/privacy', '/cancellation-policy'] as const

/**
 * Entries for the sitemap. Every venue appears exactly once, at its canonical
 * `/sites/{slug || id}` URL — branded `/s/{slug}` pages are never listed (they
 * canonicalise to the same URL). `Site.slug` is not unique in the schema, so a
 * slug claimed by more than one venue falls back to each venue's id rather than
 * listing two venues under one URL.
 */
export function buildSitemapEntries(origin: string, venues: SitemapVenue[]): MetadataRoute.Sitemap {
  const slugCount = new Map<string, number>()
  for (const v of venues) {
    const s = v.slug?.trim()
    if (s) slugCount.set(s, (slugCount.get(s) ?? 0) + 1)
  }

  const seen = new Set<string>()
  const venueEntries: MetadataRoute.Sitemap = []
  for (const v of venues) {
    const s = v.slug?.trim()
    const path = venuePath({ id: v.id, slug: s && slugCount.get(s) === 1 ? s : null })
    if (seen.has(path)) continue
    seen.add(path)
    venueEntries.push({ url: `${origin}${path}`, lastModified: v.updatedAt })
  }

  return [
    ...STATIC_PATHS.map((p) => ({ url: p === '/' ? origin : `${origin}${p}` })),
    ...venueEntries,
  ]
}
