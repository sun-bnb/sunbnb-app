import logger from '@/utils/logger'

import { GoogleAnalytics } from '@repo/ui/google-analytics'
import { PostHogAnalytics } from '@repo/ui/posthog'
import AuthAnalytics from '@/app/analytics/AuthAnalytics'
import { NextIntlClientProvider } from 'next-intl'
import { getLocale, getMessages } from 'next-intl/server'
import { geistMono, geistSans } from '@/fonts/geist'
import App from '@/app/app'
import NextAuthProvider from '@/app/nextauth'
import { GlobalCookieConsent } from '@/components/global-cookie-consent'
import { AppRouterCacheProvider } from '@mui/material-nextjs/v16-appRouter'
import GlobalStyles from '@mui/material/GlobalStyles'
import { FlagsProvider } from '@repo/ui/flags'
import { getClientFlags } from '@/app/flags'
import { auth } from '@/app/auth'
import ImpersonationBanner from '@/components/ImpersonationBanner'
import '@/app/globals.css'


/**
 * The document shell for every route except the landing page: session, locale and flags are
 * read per request here, which makes everything under this layout dynamic. The landing page
 * has its own static shell in app/(landing) so it can be served from the CDN. Shared
 * metadata lives in app/layout.tsx.
 */
export default async function AppLayout({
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
    </html>
  )
}
