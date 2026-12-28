import type { Metadata } from 'next'
import { setRequestLocale } from 'next-intl/server'
import { getBusinessEntity } from '@repo/data/business-entity'
import HomeView from '@/app/view'
import { getSiteUrl } from '@/app/seo/site-url'
import { buildHomeJsonLd, serializeJsonLd } from '@/app/seo/venue-jsonld'

// The landing page, prerendered per language and reached through the rewrite in proxy.ts
// (the browser URL is `/`). The footer's company details are the only database read; they
// are refreshed hourly in the background, never per request.
export const revalidate = 3600

export const metadata: Metadata = { alternates: { canonical: '/' } }

export default async function LandingPage({ params }: { params: Promise<{ locale: string }> }) {
  setRequestLocale((await params).locale)
  const entity = await getBusinessEntity()
  return (
    <>
      {buildHomeJsonLd(getSiteUrl()).map((entry, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(entry) }} />
      ))}
      <HomeView businessEntity={entity} />
    </>
  )
}
