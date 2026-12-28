import { NextResponse, type NextRequest } from 'next/server'
import { resolveLocale } from './i18n/resolve-locale'

/**
 * The landing page is prerendered once per language at /l/<locale> and served from the CDN.
 * This picks the copy for a request to `/` (cookie, then Accept-Language) and rewrites to it,
 * so the URL stays `/` and no server function runs for the HTML. There is no app/page.tsx:
 * without this rewrite `/` is a 404.
 *
 * Matches `/` only. Every other route is untouched and keeps resolving its locale per
 * request in i18n/request.ts.
 */
export function proxy(request: NextRequest) {
  const locale = resolveLocale(
    request.cookies.get('NEXT_LOCALE')?.value,
    request.headers.get('accept-language')
  )
  const url = request.nextUrl.clone()
  url.pathname = `/l/${locale}`
  return NextResponse.rewrite(url)
}

export const config = { matcher: ['/'] }
