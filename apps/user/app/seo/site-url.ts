/**
 * Canonical origin + "may search engines index this deployment?" (track 037 P2).
 *
 * Server-safe and dependency-free: robots, sitemap, layout metadata and the
 * JSON-LD builders all need the same two answers, and they must never drift.
 *
 * Environment signal: `NEXT_PUBLIC_APP_ENV`, which `next.config.mjs` sets from
 * Vercel's `VERCEL_ENV` (`production` | `preview` | `development`). Only the
 * `production` git branch is Vercel's production environment; `main` (preview)
 * and `test` (test.sunbnb.app) both build as `preview`, and a laptop has no
 * `VERCEL_ENV` at all. `NEXT_PUBLIC_APP_URL` cannot be the signal on its own:
 * it is the app's own origin, so it is only trustworthy as a second lock.
 * Indexing therefore requires BOTH `APP_ENV === 'production'` AND the app URL's
 * host being the production host. A misconfigured env var can only make us
 * fail closed (not indexed), never open a preview to crawlers.
 */

/** The one canonical public origin. */
export const PRODUCTION_ORIGIN = 'https://sunbnb.app'

const PRODUCTION_HOSTS = new Set(['sunbnb.app', 'www.sunbnb.app'])

type Env = { NEXT_PUBLIC_APP_ENV?: string; NEXT_PUBLIC_APP_URL?: string }

function currentEnv(): Env {
  return {
    NEXT_PUBLIC_APP_ENV: process.env.NEXT_PUBLIC_APP_ENV,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  }
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** True ONLY on the production deployment (sunbnb.app). */
export function isIndexable(env: Env = currentEnv()): boolean {
  if (env.NEXT_PUBLIC_APP_ENV !== 'production') return false
  const host = hostOf(env.NEXT_PUBLIC_APP_URL)
  return host !== null && PRODUCTION_HOSTS.has(host)
}

/**
 * Origin used to build absolute URLs. Production is always the canonical
 * `https://sunbnb.app` (so a `www` app URL never leaks into canonicals); other
 * environments use their own origin so `metadataBase` still resolves locally.
 */
export function getSiteUrl(env: Env = currentEnv()): string {
  if (isIndexable(env)) return PRODUCTION_ORIGIN
  const raw = env.NEXT_PUBLIC_APP_URL
  if (raw && hostOf(raw)) return new URL(raw).origin
  return PRODUCTION_ORIGIN
}

/** Evaluated at module load for convenience; prefer `getSiteUrl()` in tests. */
export const SITE_URL = getSiteUrl()

/** Path segment for a venue: slug when it has one, else the id. */
export function venuePath(site: { id: string; slug?: string | null }): string {
  const key = site.slug?.trim() ? site.slug.trim() : site.id
  return `/sites/${encodeURIComponent(key)}`
}
