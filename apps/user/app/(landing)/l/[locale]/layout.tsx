import { notFound } from 'next/navigation'
import { NextIntlClientProvider } from 'next-intl'
import { setRequestLocale } from 'next-intl/server'
import { AppRouterCacheProvider } from '@mui/material-nextjs/v16-appRouter'
import GlobalStyles from '@mui/material/GlobalStyles'
import { GoogleAnalytics } from '@repo/ui/google-analytics'
import AuthAnalytics from '@/app/analytics/AuthAnalytics'
import NextAuthProvider from '@/app/nextauth'
import UnauthenticatedApp from '@/app/unauthenticated-app'
import { GlobalCookieConsent } from '@/components/global-cookie-consent'
import LandingPostHog from '@/components/landing/landing-posthog'
import { geistMono, geistSans } from '@/fonts/geist'
import { LOCALES, isLocale } from '@/i18n/resolve-locale'
import '@/app/globals.css'

/**
 * The landing page's document shell. STATIC: it must not read the session, cookies, headers
 * or the database per request — one call to auth(), getLocale() without setRequestLocale(),
 * cookies() or headers() anywhere under here turns the page dynamic again and the HTML goes
 * back to waiting for a server function (3 s cold). `next build` shows the route as SSG (●);
 * check that after any change here.
 *
 * What the app shell (app/(app)/layout.tsx) resolves on the server is resolved in the browser
 * instead: the session is fetched by SessionProvider (no `session` prop), so the header
 * starts signed-out and fills in. Feature flags are not provided (useFlag is fail-closed)
 * and the impersonation banner is not drawn on this page.
 */
export const dynamicParams = false

export function generateStaticParams() {
  return LOCALES.map((locale) => ({ locale }))
}

export default async function LandingLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode
  params: Promise<{ locale: string }>
}>) {
  const { locale } = await params
  if (!isLocale(locale)) notFound()
  setRequestLocale(locale)
  const messages = (await import(`../../../../messages/${locale}.json`)).default

  return (
    <html lang={locale}>
      <body className={`${geistSans.variable} ${geistMono.variable} font-sans antialiased bg-cream min-h-screen`}>
        <AppRouterCacheProvider options={{ enableCssLayer: true }}>
          {/* Same layer order as the app shell; see the note there. */}
          <GlobalStyles styles="@layer theme, base, mui, components, utilities;" />
          <NextAuthProvider>
            <NextIntlClientProvider locale={locale} messages={messages}>
              <UnauthenticatedApp>{children}</UnauthenticatedApp>
              <GlobalCookieConsent />
              <GoogleAnalytics measurementId={process.env.NEXT_PUBLIC_GA4_ID} />
              <LandingPostHog />
              <AuthAnalytics />
            </NextIntlClientProvider>
          </NextAuthProvider>
        </AppRouterCacheProvider>
      </body>
    </html>
  )
}
