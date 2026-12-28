'use client'

import { useState, type ReactNode } from 'react'
import DirectionsIcon from '@mui/icons-material/Directions'
import { useTranslations } from 'next-intl'
import {
  amenityKeys,
  buildDirectionsUrl,
  formatMenuPrice,
  groupMenu,
  type MenuPreviewProduct,
} from '@/app/(app)/sites/venue-content'
import { AMENITY_ICON, AMENITY_LABEL_KEY } from '@/components/site/amenity-meta'
import { formatSiteAddress, isDisplayableAddress } from '@repo/data/site-address'

/**
 * Content sections of the standard venue page (track 037 P3a). Client
 * components only so they can use next-intl hooks; they render on the server
 * too, so the text is in the HTML. Look mirrors the opening-hours block.
 */

const MENU_CATEGORY_LABEL: Record<string, 'Food' | 'Drinks' | 'Snacks' | 'Accessories'> = {
  food: 'Food',
  drink: 'Drinks',
  snack: 'Snacks',
  accessory: 'Accessories',
}

/** First N menu items shown before "show all". */
export const MENU_PREVIEW_LIMIT = 6

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="pt-5">
      <div className="flex items-center gap-3">
        <h2 id={id} className="text-sm font-bold uppercase tracking-wide">{title}</h2>
        <span className="h-px flex-1 bg-gray-200" aria-hidden="true" />
      </div>
      <div className="mt-2">{children}</div>
    </section>
  )
}

export function Amenities({ services }: { services: string[] | undefined }) {
  const t = useTranslations('SiteView')
  const keys = amenityKeys(services)
  if (keys.length === 0) return null
  return (
    <Section id="venue-amenities" title={t('venueAmenities')}>
      <ul className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm text-gray-700">
        {keys.map(k => {
          const Icon = AMENITY_ICON[k]
          return (
            <li key={k} className="flex items-center gap-2">
              <span className="text-gray-500" aria-hidden="true"><Icon fontSize="small" /></span>
              {t(AMENITY_LABEL_KEY[k])}
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

export function Location({ site, countryName }: {
  site: {
    locationLat?: string
    locationLng?: string
    googlePlaceId?: string | null
    addressStreet?: string | null
    addressPostalCode?: string | null
    addressCity?: string | null
    addressCountry?: string | null
  }
  /** Localised on the server; falls back to the ISO code. */
  countryName?: string
}) {
  const t = useTranslations('SiteView')
  const href = buildDirectionsUrl(site)
  const address = {
    street: site.addressStreet,
    postalCode: site.addressPostalCode,
    city: site.addressCity,
    country: site.addressCountry,
  }
  const lines = isDisplayableAddress(address)
    ? formatSiteAddress(address, { countryName: countryName ?? site.addressCountry ?? undefined })
    : []
  if (!href && lines.length === 0) return null
  return (
    <Section id="venue-location" title={t('venueLocation')}>
      {lines.length > 0 && (
        <address className="mb-2 text-sm not-italic leading-relaxed text-gray-700">
          {lines.map((line, i) => <div key={i}>{line}</div>)}
        </address>
      )}
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink"
        >
          <DirectionsIcon style={{ fontSize: 18 }} aria-hidden="true" />
          {t('venueGetDirections')}
          <span className="sr-only"> {t('venueOpensNewTab')}</span>
        </a>
      )}
    </Section>
  )
}

/**
 * States only what /cancellation-policy publishes (sections 3, 4, 6); the code
 * path behind each line is documented in track 037. `hasMenu` gates the food
 * line, which is only relevant when the venue sells food and drinks in the app.
 */
export function GoodToKnow({ hasMenu }: { hasMenu: boolean }) {
  const t = useTranslations('SiteView')
  return (
    <Section id="venue-good-to-know" title={t('venueGoodToKnow')}>
      <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-gray-700">
        <li>{t('venuePolicyCancel')}</li>
        <li>{t('venuePolicyVenueCancels')}</li>
        {hasMenu && <li>{t('venuePolicyFood')}</li>}
      </ul>
      <a href="/cancellation-policy" className="mt-2 inline-block text-sm text-blue-600 underline hover:text-blue-800">
        {t('venuePolicyLink')}
      </a>
    </Section>
  )
}

export function MenuPreview({ products }: { products: MenuPreviewProduct[] }) {
  const t = useTranslations('SiteView')
  const tm = useTranslations('Menu')
  const [expanded, setExpanded] = useState(false)
  const { groups, total } = groupMenu(products, expanded ? undefined : MENU_PREVIEW_LIMIT)
  if (total === 0) return null
  return (
    <Section id="venue-menu" title={t('venueMenu')}>
      <p className="text-xs text-gray-500">{t('venueMenuHint')}</p>
      <div className="mt-2 space-y-3">
        {groups.map(g => (
          <div key={g.category}>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
              {tm(MENU_CATEGORY_LABEL[g.category]!)}
            </h3>
            <ul className="mt-1 divide-y divide-gray-100 text-sm text-gray-700">
              {g.items.map(p => (
                <li key={p.id} className="flex justify-between gap-4 py-1.5">
                  <span>{p.name}</span>
                  <span className="tabular-nums text-gray-900">{formatMenuPrice(p.totalPrice)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {total > MENU_PREVIEW_LIMIT && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(e => !e)}
          className="mt-2 text-sm font-medium text-blue-600 underline hover:text-blue-800"
        >
          {expanded ? t('venueShowLess') : t('venueShowAll', { count: total })}
        </button>
      )}
    </Section>
  )
}
