import logger from '@/utils/logger'

import prisma from '@repo/data/PrismaCient'
import { Metadata } from 'next'
import { after } from 'next/server'
import { refreshGoogleRatingIfStale } from '@/service/googleRatingService'
import { auth } from '@/app/auth'
import SiteView from './view'
import ErrorCard from '@/components/ErrorCard'
import { countAvailableToday } from '@/service/availabilityService'
import { countSiteBookings } from '@/service/bookingCountService'
import { bookingCountBadge } from '@/app/(app)/sites/booking-badge'
import { LAYOUT_ELEMENT_SELECT } from '@/app/(app)/sites/layout-element-select'
import { getVenueSeo } from '@/app/seo/venue-seo'
import { venuePath, getSiteUrl } from '@/app/seo/site-url'
import { getLocale } from 'next-intl/server'
import { countryDisplayName, galleryImages } from '@/app/(app)/sites/venue-content'
import { buildBreadcrumbJsonLd, buildLocalBusinessJsonLd, serializeJsonLd } from '@/app/seo/venue-jsonld'

async function getSite(idOrSlug: string, userId: string) {

  const includeReservations = !!userId

  const site = await prisma.site.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: {
      workingHours: true,
      images: {
        select: { url: true, width: true, height: true, alt: true },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      },
      layoutElements: { select: LAYOUT_ELEMENT_SELECT },
      inventoryItems: {
        where: {
          status: 'active'
        },
        // Track 020 P5s3: a tight SELECT instead of full rows. The consumer
        // app reads only geometry/grouping fields (audited: SunbedSelection +
        // SiteSunbedMarker + SchematicSelection + sunbed-preselection); the
        // full rows shipped image, partner-internal `notes`, price, userId and
        // timestamps for EVERY seat — ~4.3MB of RSC payload at 4 400 items.
        // Pair partners are id stubs: every consumer reads only `.id`.
        select: {
          id: true,
          number: true,
          seatLabel: true,
          locationLat: true,
          locationLng: true,
          schematicX: true,
          schematicY: true,
          rotation: true,
          label: true,
          status: true,
          category: true,
          group: true,
          sunbedGroupId: true,
          ...(includeReservations && {
            reservations: {
              where: { userId },
              orderBy: { from: 'desc' as const }
            }
          }),
          sunbedGroup: {
            select: { items: { select: { id: true } } }
          }
        }
      },
      rentalItems: {
        where: { active: true },
        orderBy: { name: 'asc' }
      }
    }
  })

  return site

}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params
  const site = await getVenueSeo(id)

  // Unknown or not publicly discoverable (draft, no inventory, payments not ready…):
  // reachable by link, never in search results.
  if (!site || !site.discoverable) {
    return { title: site?.name ?? { absolute: 'Sunbnb' }, robots: { index: false, follow: false } }
  }

  const title = site.name
  const description = site.description || ''
  const gallery = galleryImages(site)
  const image = gallery[0]?.url

  return {
    title,
    description,
    // One URL per venue: slug when it has one, even when reached by id.
    alternates: { canonical: venuePath(site) },
    openGraph: {
      title,
      description,
      url: venuePath(site),
      // Up to four photos, cover first; Twitter keeps the cover only.
      ...(gallery.length > 0 && { images: gallery.slice(0, 4).map(g => ({ url: g.url })) }),
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      ...(image && { images: [image] }),
    },
  }
}

export default async function Site({ params }: { params: Promise<{ id: string }> }) {

  const { id } = await params
  logger.debug('Site page params', { id })
  
  const session = await auth()

  const apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_CLIENT_KEY
    || process.env.GOOGLE_MAPS_API_KEY as string

  const appUrl = process.env.APP_URL as string

  const site = await getSite(id, session?.user?.id)
  if (!site) return <ErrorCard title="Beach not found" message={`We couldn't find the beach you're looking for.`} showHomeLink />

  // Refresh a stale Google rating snapshot (track 037) after the response is sent, so the visitor
  // never waits on Google; this render shows whatever is stored. Never throws.
  after(() => refreshGoogleRatingIfStale(site))

  // Compute today's canonical availability count server-side so the header has
  // a correct initial value before the client-side RTK Query resolves. Only
  // computed when the site has the sunbeds feature (schema default: ["sunbeds"]).
  const siteFeatures = site.features ?? ['sunbeds']
  const hasSunbeds = siteFeatures.includes('sunbeds')
  const initialAvailableCount = hasSunbeds
    ? (await countAvailableToday(site.id)).availableCount
    : undefined

  // Social proof (track 037 P4): our own qualifying bookings, rounded DOWN to a step, nothing under
  // 25. Cached per venue for an hour; a failed count must never take the venue page down.
  const bookingBadge = hasSunbeds
    ? await countSiteBookings(site.id).then(bookingCountBadge).catch((error) => {
        logger.error('Booking count failed', { error, siteId: site.id })
        return null
      })
    : null

  // Menu preview (track 037 P3a): same gate as the ordering menu — the venue sells
  // F&B in the app (appSalesEnabled) AND has active products. One tight query, only
  // for venues that sell; sold-out products are left out as Menu.tsx does.
  const menuProducts = site.appSalesEnabled
    ? await prisma.product.findMany({
        where: { siteId: site.id, active: true, soldOut: false },
        select: { id: true, name: true, category: true, totalPrice: true },
        orderBy: { name: 'asc' },
      })
    : []

  // Structured data only for venues that are in the public catalogue.
  const seo = await getVenueSeo(id)
  const jsonLd = seo?.discoverable
    ? (() => {
        const origin = getSiteUrl()
        const url = `${origin}${venuePath(seo)}`
        const urls = galleryImages(seo).map(g => g.url)
        return [
          buildLocalBusinessJsonLd({
            ...seo,
            url,
            image: urls,
            address: {
              street: seo.addressStreet,
              postalCode: seo.addressPostalCode,
              city: seo.addressCity,
              country: seo.addressCountry,
            },
          }),
          buildBreadcrumbJsonLd(origin, { name: seo.name, url }),
        ]
      })()
    : []

  const addressCountryName = countryDisplayName(site.addressCountry, await getLocale())

  return (
    <div>
      {jsonLd.map((entry, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(entry) }} />
      ))}
      <SiteView site={site} apiKey={apiKey} initialAvailableCount={initialAvailableCount} canonicalUrl={`${getSiteUrl()}${venuePath(site)}`} menuProducts={menuProducts} addressCountryName={addressCountryName} bookingBadge={bookingBadge} />
    </div>
  )

}