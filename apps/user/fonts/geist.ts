import localFont from 'next/font/local'

/**
 * Geist — the app's body and mono faces. Defined once so every document shell (the app
 * layout, the static landing layout and the root not-found) loads the same files.
 */
export const geistSans = localFont({
  src: '../app/fonts/GeistVF.woff',
  variable: '--font-geist-sans',
})

export const geistMono = localFont({
  src: '../app/fonts/GeistMonoVF.woff',
  variable: '--font-geist-mono',
})
