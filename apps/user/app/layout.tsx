import logger from '@/utils/logger'

import type { Metadata } from 'next'
import { GoogleAnalytics } from '@repo/ui/google-analytics'
import { PostHogAnalytics } from '@repo/ui/posthog'
import AuthAnalytics from './analytics/AuthAnalytics'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages } from 'next-intl/server'
import localFont from 'next/font/local'
import App from './app'
import NextAuthProvider from './nextauth'
import { GlobalCookieConsent } from '@/components/global-cookie-consent'
import { AppRouterCacheProvider } from '@mui/material-nextjs/v16-appRouter'
import GlobalStyles from '@mui/material/GlobalStyles'
import { FlagsProvider } from '@repo/ui/flags'
import { getClientFlags } from './flags'
import { auth } from './auth'
import ImpersonationBanner from '@/components/ImpersonationBanner'
import './globals.css'
import { getSiteUrl, isIndexable } from './seo/site-url'
import StoreProvider from "./StoreProvider"

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
})
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
})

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


export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {

  const locale = await getLocale()
  const messages = await getMessages()
  const flags = await getClientFlags()
  const session = await auth()
  const impersonatingUser = (session?.user as { impersonating?: boolean; email?: string | null } | undefined)
  const isImpersonating = !!impersonatingUser?.impersonating

  return (
    <html lang={locale}>
      <StoreProvider>
        <body className={`${geistSans.variable} ${geistMono.variable} font-sans antialiased bg-cream min-h-screen ${isImpersonating ? 'pt-10' : ''}`}>
          {/* Collects Emotion's styles into <head> via useServerInsertedHTML; without
              it MUI's SSR <style> tags render inline and every page fails hydration. */}
          <AppRouterCacheProvider options={{ enableCssLayer: true }}>
            {/* Emitted by Emotion ahead of every MUI rule, so the layer order is fixed even
                when Emotion's <style> lands before globals.css (otherwise `mui` is declared
                first, ranks lowest, and Tailwind's preflight strips MUI components). */}
            <GlobalStyles styles="@layer theme, base, mui, components, utilities;" />
            {isImpersonating && <ImpersonationBanner email={impersonatingUser?.email} />}
            <FlagsProvider value={flags}>
              <NextAuthProvider session={session}>
                <NextIntlClientProvider messages={messages}>
                  <App>
                    {children}
                  </App>
                  <GlobalCookieConsent />
                  <GoogleAnalytics measurementId={process.env.NEXT_PUBLIC_GA4_ID} />
                  {/* Not while impersonating: a sudo session must not pollute the user's analytics. */}
                  {!isImpersonating && <PostHogAnalytics apiKey={process.env.NEXT_PUBLIC_POSTHOG_KEY} app="user" environment={process.env.NEXT_PUBLIC_APP_ENV} userId={session?.user?.id} />}
                  <AuthAnalytics />
                </NextIntlClientProvider>
              </NextAuthProvider>
            </FlagsProvider>
          </AppRouterCacheProvider>
        </body>
      </StoreProvider>
    </html>
  )
}
