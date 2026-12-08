import localFont from 'next/font/local'

/**
 * Fraunces — the landing page's display face (variable: opsz, wght, SOFT, WONK).
 * Self-hosted: next/font/google fetched fonts.googleapis.com at build/dev time and
 * Turbopack choked when Google answered with query-string font URLs. See ./README.md.
 * Shared by app/view.tsx (via `.variable`) and the confirmation ticket (via `.className`).
 */
export const fraunces = localFont({
  src: './fraunces/Fraunces-Roman-latin.woff2',
  weight: '100 900',
  style: 'normal',
  variable: '--sb-display',
  display: 'swap',
})
