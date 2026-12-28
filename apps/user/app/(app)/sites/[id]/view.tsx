'use client'

import logger from '@/utils/logger'

import { Reservation, SiteProps } from '@/app/(app)/sites/types'
import Divider from '@mui/material/Divider'
import RestaurantIcon from '@mui/icons-material/Restaurant'
import ExpandLessIcon from '@mui/icons-material/ExpandLess'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import EventNoteIcon from '@mui/icons-material/EventNote'
import Image from 'next/image'
import { useTranslations } from 'next-intl'
import { useState, useEffect } from 'react'
import { setValue } from '@/store/features/sites/sitesSlice'
import { RootState } from '@/store/store'
import { useDispatch, useSelector } from 'react-redux'
import dayjs from 'dayjs'
import {
  useGetAvailabilityBySiteAndTimeRangeQuery,
} from '@/store/features/api/apiSlice'

import GoogleRatingLine from '@/components/site/GoogleRatingLine'
import { currentGoogleRating } from '@repo/data/google-rating'
import { shouldShowGoogleRating } from '@/app/(app)/sites/googleRatingGate'
import BookingSurface from '@/components/booking/BookingSurface'
import ShareButton from '@/components/site/ShareButton'
import SiteFooter from '@/components/SiteFooter'
import { CompactAmenityIcons } from '@/components/site/amenity-meta'
import VenueGallery from '@/components/site/VenueGallery'
import { Amenities, Location, GoodToKnow, MenuPreview } from '@/components/site/VenueSections'
import { formatWallClockTime, galleryImages, type MenuPreviewProduct } from '@/app/(app)/sites/venue-content'
import { useRouter, usePathname } from 'next/navigation'
import { CookieConsent } from '@repo/ui/cookie-consent'
import { trackViewItem } from '@/app/analytics/track'
import { siteCategory } from '@/app/analytics/funnel'

const weekDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export interface SiteViewBrand {
  brandName: string
  tagline?: string | null
  bgColor?: string | null
  fgColor?: string | null
  logoUrl?: string | null
}

export default function SiteView({ site, apiKey, brand, initialAvailableCount, canonicalUrl, menuProducts, addressCountryName, bookingBadge }: {
  site: SiteProps
  apiKey: string
  brand?: SiteViewBrand
  initialAvailableCount?: number
  /** Standard page only: absolute canonical URL for the share button. */
  canonicalUrl?: string
  /** Standard page only: active, in-stock products when the venue sells F&B in the app. */
  menuProducts?: MenuPreviewProduct[]
  /** Rounded-down booking count (see `bookingCountBadge`); null = show nothing. Standard page only. */
  bookingBadge?: number | null
  /** Standard page only: the venue's country, localised on the server (avoids an ICU mismatch on hydration). */
  addressCountryName?: string
}) {

  const router = useRouter()
  const pathname = usePathname()

  const dispatch = useDispatch()
  const sitesState = useSelector((state: RootState) => state.sites)

  const [ weekDaysOpen, setWeekDaysOpen ] = useState<boolean>(false)

  // GA4 view_item: one per site page view (no-op until cookie consent).
  useEffect(() => {
    trackViewItem({ id: site.id, name: site.name }, siteCategory(site.features))
  }, [site.id])

  // The booking funnel — drawer state, the on-mount bootstrap and the peek
  // arithmetic — lives in BookingSurface (track 023 P2). This component is the
  // page AROUND it: cover, counts, services, description, opening hours.

  // Track 020 P5s3: this page previously ALSO ran useGetSiteByIdQuery here,
  // re-downloading the entire site (all items with nested pair objects) that
  // the server component had just shipped in the RSC payload — the result was
  // only ever read as `fetchedSite || site` and refetch was never called. The
  // RSC-provided prop is the single source now; the /api/sites/[id] route
  // remains for the POS flow, which has no server-provided site.


  let inventoryItems = site.inventoryItems

  const activeSiteForFeatures = site
  const siteFeatureList = activeSiteForFeatures.features ?? ['sunbeds']
  const hasSunbedsFeature = siteFeatureList.includes('sunbeds')

  // Derive from/to for the availability query using the same logic as SunbedSelection
  // (dateRange from Redux, defaulting to today). This ensures the header count,
  // the sunbed grid, and bookings all reference the same availability response
  // (RTK Query dedupes identical args — no extra request).
  const dateRange = sitesState.dateRange || [
    dayjs().startOf('day').toISOString(),
    dayjs().endOf('day').toISOString(),
  ]
  const availabilityFrom = dateRange[0]
  const availabilityTo = dateRange[1]

  const { data: availabilityResponse } = useGetAvailabilityBySiteAndTimeRangeQuery(
    { siteId: site.id, from: availabilityFrom, to: availabilityTo },
    { skip: !hasSunbedsFeature }
  )

  // Stored snapshot only (track 037); null unless it belongs to the current place ID.
  const googleRating = currentGoogleRating(site)
  // itemCount: number of active inventory items (length of page.tsx's active-filtered list)
  const itemCount = hasSunbedsFeature ? inventoryItems?.length : undefined
  // availableCount: from RTK Query (canonical rule), falling back to server-computed
  // initialAvailableCount while the query is loading or no date range is committed yet.
  const availableCount = hasSunbedsFeature
    ? (availabilityResponse
        ? availabilityResponse.availability.filter(a => a.available).length
        : initialAvailableCount)
    : undefined

  let allReservations: Reservation[] = []
  if (inventoryItems) {
    allReservations = inventoryItems.flatMap(item => (item.reservations || []))
  }

  const now = dayjs()

  const siteWorkingHours = site.workingHours || []
  const siteWeekDays = weekDaysOpen ? siteWorkingHours : siteWorkingHours?.filter(wh => wh.day === (now.day() === 0 ? 7 : now.day()))

  const whMaxHeight = weekDaysOpen ? 'max-h-[260px]' : 'max-h-[100px]'

  const t = useTranslations('SiteView')
  // Standard page only: cover + extra photos. A lone cover keeps the original single-image render.
  const gallery = brand ? [] : galleryImages(site)
  const showGallery = gallery.length > 1 || (gallery.length === 1 && !site.image)
  const hasMenu = !brand && (menuProducts?.length ?? 0) > 0

  return (
    <div className={`mx-auto max-w-6xl min-h-screen ${brand ? '' : 'bg-cream pt-[80px]'}`}
      style={brand ? { backgroundColor: brand.bgColor || '#faf9f6', color: brand.fgColor || '#111827' } : undefined}
    >
      {/* Sticky cookie dialog pinned below the search bar (top of page when branded,
          which has no header). Cookie-gated: shows only until consent is stored. */}
      <CookieConsent
        placement="top"
        hasAnalytics
        stickyOffsetClass={brand ? 'top-0' : 'top-[80px]'}
      />
      <div className="lg:flex lg:gap-8 lg:px-6 lg:pt-4">
        {/* Left column: site info */}
        <div className="lg:flex-3 lg:min-w-0">
        <div className="relative overflow-hidden lg:rounded-xl" onClick={() => {
          dispatch(setValue({ focused: false }))
        }}>
          <div className={`w-full leading-0 ${brand ? '' : 'border-t border-cream'}`}>
            {showGallery ? (
              <VenueGallery images={gallery} venueName={site.name || ''} />
            ) : (
              (site.image && site.imageWidth && site.imageHeight) && (
                brand ? (
                  <img width={site.imageWidth} height={site.imageHeight} alt={site.description || ''} className="block w-full h-auto" src={site.image} />
                ) : (
                  <Image width={site.imageWidth} height={site.imageHeight} alt={site.description || ''} className="block w-full h-auto lg:rounded-xl" src={site.image} />
                )
              )
            )}
          </div>
          {brand ? (
            <>
              <div className="absolute inset-0 bg-linear-to-b from-black/80 via-black/40 to-transparent" style={{ height: '60%' }}></div>
              <div className="absolute top-3 left-3 right-14">
                <h1 className="text-2xl font-bold text-white drop-shadow-lg">{brand.brandName}</h1>
                {brand.tagline && (
                  <p className="text-sm text-white/85 mt-0.5 drop-shadow-md">{brand.tagline}</p>
                )}
              </div>
              <button
                onClick={() => {
                  const slugMatch = pathname.match(/^\/s\/([^/]+)/)
                  const target = slugMatch ? `/s/${slugMatch[1]}/reservations` : '/reservations'
                  router.push(target)
                }}
                className="absolute bottom-3 right-3 flex items-center justify-center w-9 h-9 rounded-full bg-black/40 backdrop-blur-xs text-white hover:bg-black/60 transition-colors"
              >
                <EventNoteIcon style={{ fontSize: 20 }} />
              </button>
            </>
          ) : (
            <>
              <div className="pointer-events-none absolute inset-0 bg-linear-to-b from-cream to-transparent via-transparent h-100"></div>
              <div className="pointer-events-none absolute top-2 left-3 text-2xl bg-black/30 px-3 py-1 rounded-lg text-white backdrop-blur-xs font-semibold">
                { site.name }
              </div>
            </>
          )}
        </div>
        <div className={brand ? 'px-3' : 'py-3 px-3'}>
          <div className={`flex justify-between items-center ${brand ? 'bg-black/30 -mx-3 px-3 py-2' : ''}`}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              {hasSunbedsFeature && (
              <div>
                <span className="mr-1">&#x26F1;</span>
                <span className={brand ? 'text-green-400 font-medium' : (availableCount || 0) > 0 ? 'text-green-600 font-medium' : 'text-red-500 font-medium'}>{availableCount}</span>
                <span className={brand ? 'text-white/50 mx-px' : 'text-gray-300 mx-px'}>/</span>
                <span className={brand ? 'text-white/60' : 'text-gray-400'}>{itemCount}</span>
              </div>
              )}
              {
                site.distance &&
                  <div className={brand ? 'text-white/90' : 'text-gray-600'}>
                    <span className="mr-px">{Math.round(site.distance)}</span>
                    <span className={`text-xs ${brand ? 'text-white/60' : 'text-gray-400'}`}>KM</span>
                  </div>
              }
              {
                site.price &&
                  <div className={brand ? 'text-white font-medium' : 'text-gray-700 font-medium'}>
                    <span>&#8364;</span>
                    <span>{site.price}</span>
                  </div>
              }
              {
                !brand && bookingBadge != null &&
                  <div className="text-gray-600">{t('venueBookings', { count: bookingBadge })}</div>
              }
              {googleRating && shouldShowGoogleRating(site.googlePlaceId, !!brand) && (
                <GoogleRatingLine placeId={site.googlePlaceId} rating={googleRating.rating} count={googleRating.count} />
              )}
            </div>
            {brand ? (
              <div className="flex gap-1">
                <CompactAmenityIcons
                  services={site.services}
                  wrap={(k, icon) => (
                    <div key={`service-${k}`} className="border border-white/30 rounded-md px-1 py-px text-white/80">
                      <div className="-mt-px">{icon}</div>
                    </div>
                  )}
                />
              </div>
            ) : canonicalUrl ? (
              // Standard page: amenities are listed with labels below, so the
              // compact icons give way to the share button.
              <ShareButton url={canonicalUrl} title={site.name || ''} />
            ) : null}
          </div>
          <div className={`pt-2 text-sm leading-relaxed ${brand ? 'mt-2' : 'text-gray-600'}`}>
            { site.description }
          </div>
          {site.restaurantId && (
            <a
              href={`/sites/${site.id}/table`}
              className="mt-3 flex items-center justify-center gap-2 rounded-lg bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
            >
              <RestaurantIcon style={{ fontSize: 18 }} />
              {t('Reserve a table')}
            </a>
          )}
          <div className={`pt-3 ${whMaxHeight} overflow-hidden`}>
            <Divider textAlign="left">
              <span className="text-sm font-bold">{t('OPENING HOURS')}</span>
            </Divider>
            {
              siteWeekDays.map(wh => {
                const currentDay = now.day() === 0 ? 7 : now.day()
                const isCurrentDay = currentDay === wh.day
                return (
                  <div key={wh.id} className={`flex justify-between ${isCurrentDay ? 'font-bold' : ''}`}>
                    <div>{weekDays[wh.day - 1]}</div>
                    <div>{formatWallClockTime(wh.openTime)} - {formatWallClockTime(wh.closeTime)}</div>
                  </div>
                )
              })
            }
            <Divider textAlign="center">
              <span className="text-sm font-bold">
                {
                  weekDaysOpen ? 
                    <ExpandLessIcon sx={{ marginTop: '-4px' }}
                      onClick={() => setWeekDaysOpen(false) }/> :
                    <ExpandMoreIcon sx={{ marginTop: '-4px' }}
                      onClick={() => setWeekDaysOpen(true) }/>

                }
                
              </span>
            </Divider>
          </div>
          {!brand && (
            <>
              <Amenities services={site.services} />
              {hasMenu && <MenuPreview products={menuProducts!} />}
              <Location site={site} countryName={addressCountryName} />
              <GoodToKnow hasMenu={hasMenu} />
            </>
          )}
        </div>
        {/* Mobile footer sits above the booking bar's spacer; desktop gets a full-width one below. */}
        {!brand && <SiteFooter className="lg:hidden px-3 pt-6 pb-4" />}
        </div>
        {/* The booking funnel: sticky sidebar at lg, fixed drawer below it. */}
        <BookingSurface
          site={site}
          apiKey={apiKey}
          theme={brand ? { background: brand.bgColor, foreground: brand.fgColor } : undefined}
        />
      </div>
      {!brand && <SiteFooter className="hidden lg:block px-6 pt-8 pb-10" />}
    </div>
  );

}