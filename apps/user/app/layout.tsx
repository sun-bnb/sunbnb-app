import type { Metadata } from 'next'
import { getSiteUrl, isIndexable } from './seo/site-url'
import StoreProvider from './StoreProvider'

export const metadata: Metadata = {
  // Absolute URLs (canonical, OG) resolve against the deployment's own origin; the canonical
  // production origin on sunbnb.app. See app/seo/site-url.ts.
  metadataBase: new URL(getSiteUrl()),
  title: { default: 'Sunbnb - Your place under the sun', template: '%s | Sunbnb' },
  description: 'Sunbed reservation made easy',
  // Only sunbnb.app is indexable; test, previews and local must never be.
  ...(!isIndexable() && { robots: { index: false, follow: false } }),
  icons: {
    icon: '/logo.ico',
    apple: '/logo-lila.png'
  },
  openGraph: {
    title: 'Sunbnb - Your place under the sun',
    description: 'Sunbed reservation made easy',
    url: 'https://sunbnb.app',
    siteName: 'Sunbnb',
    images: [
      {
        url: 'https://sunbnb.app/sunbnb-thumbnail.png',
        width: 561,
        height: 348,
      },
    ],
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Sunbnb - Your place under the sun',
    description: 'Sunbed reservation made easy',
    images: ['https://sunbnb.app/sunbnb-thumbnail.png'],
  }
}


/**
 * Pass-through root. The document (<html>, <body>, providers) is rendered by one of two
 * shells below it: app/(app)/layout.tsx, which reads the session, locale and flags per
 * request, and app/(landing)/l/[locale]/layout.tsx, which reads nothing from the request so
 * the landing page prerenders. A layout here that touched cookies or headers would make
 * every route dynamic again, the landing page included.
 *
 * The Redux store is provided HERE, above both shells, so it survives navigation between
 * them: the landing search bar stores the chosen place and /sites reads it.
 */
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <StoreProvider>{children}</StoreProvider>
}
