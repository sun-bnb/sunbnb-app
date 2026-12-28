import type { MetadataRoute } from 'next'
import { listDiscoverableSiteRefs } from '@/service/siteService'
import { getSiteUrl, isIndexable } from '@/app/seo/site-url'
import { buildSitemapEntries } from '@/app/seo/sitemap-entries'
import logger from '@/utils/logger'

// Rebuilt at most hourly: one cheap query, not per-request DB work.
export const revalidate = 3600

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Non-production deployments are disallowed in robots.txt; don't advertise their venues either.
  if (!isIndexable()) return []
  try {
    const rows = await listDiscoverableSiteRefs()
    return buildSitemapEntries(
      getSiteUrl(),
      rows.map((r) => ({ id: r.id, slug: r.slug, updatedAt: r.updated_at }))
    )
  } catch (error) {
    // Never fail the sitemap on a DB blip: serve the static pages.
    logger.error('Sitemap venue query failed', { error })
    return buildSitemapEntries(getSiteUrl(), [])
  }
}
