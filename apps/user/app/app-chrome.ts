export type AppChrome = 'bare' | 'unauthenticated' | 'authenticated'
export type SessionStatus = 'loading' | 'authenticated' | 'unauthenticated'

/**
 * Which page chrome a route gets. Pure so `App` can decide during render (the page must be in
 * the server HTML) and so the rules are table-testable.
 */
export function chromeForPath(pathname: string, status: SessionStatus): AppChrome {
  if (
    pathname.includes('/demo') ||
    pathname.includes('/pos') ||
    // The short QR entry (track 022) is the same chrome-free landing as /pos.
    // startsWith, not includes: '/q' as a substring would match unrelated paths.
    pathname.startsWith('/q/') ||
    // A guest's SUNBED reservation page gets the app header (a way back into the app).
    // The table-deposit page keeps its chrome-free guest view: it is a return target for
    // embedded restaurant flows.
    (pathname.startsWith('/table-reservations') && status === 'unauthenticated') ||
    pathname.includes('/receipt') ||
    pathname.includes('/pass') ||
    pathname.startsWith('/sign-in') ||
    pathname.startsWith('/forgot-password') ||
    pathname.startsWith('/reset-password') ||
    pathname.startsWith('/s/') ||
    pathname.startsWith('/embed') ||
    pathname.startsWith('/tables/') ||
    (pathname.includes('/complete') && status !== 'authenticated')
  ) {
    return 'bare'
  }
  if (pathname === '/') return 'unauthenticated'
  return 'authenticated'
}
