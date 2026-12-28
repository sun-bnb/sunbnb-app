import type { MetadataRoute } from 'next'
import { getSiteUrl, isIndexable } from '@/app/seo/site-url'

/** Private, transactional or non-content paths: never useful in search results. */
export const DISALLOWED_PATHS = [
  '/api/',
  '/account',
  '/reservations',
  '/table-reservations',
  '/payment',
  '/q/',
  '/tables/',
  '/tabs/',
  '/embed/',
  '/frames/',
  '/demo',
  '/sign-in',
  '/forgot-password',
  '/reset-password',
  // Legacy staff POS under a venue: /sites/<id>/pos
  '/sites/*/pos',
  // Legacy dine-in alias: redirects to the table-credential page /tables/<id>
  '/sites/*/dine',
]

export function buildRobots(env?: Parameters<typeof isIndexable>[0]): MetadataRoute.Robots {
  if (!isIndexable(env)) {
    return { rules: [{ userAgent: '*', disallow: '/' }] }
  }
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: DISALLOWED_PATHS }],
    sitemap: `${getSiteUrl(env)}/sitemap.xml`,
  }
}

export default function robots(): MetadataRoute.Robots {
  return buildRobots()
}
