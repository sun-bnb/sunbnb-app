import { useLocale, useTranslations } from 'next-intl'
import { googleMapsPlaceUrl } from '@repo/data/google-rating'

/** The Google "G" mark, drawn inline so the page loads nothing from Google for it. */
function GoogleG({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden="true" focusable="false">
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.5 5.8c4.4-4.1 7.1-10.1 7.1-17.5z" />
      <path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.4 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.5 42.6 14.6 48 24 48z" />
    </svg>
  )
}

/**
 * One inline line from the stored Google rating snapshot: `★ 4.2 (1,230) G`, linking to the place
 * on Google Maps (track 037). Renders in server and client trees alike; the caller decides whether
 * the venue qualifies (`shouldShowGoogleRating` + `currentGoogleRating`).
 */
export default function GoogleRatingLine({
  placeId,
  rating,
  count,
  compact = false,
}: {
  placeId: string
  rating: number
  count: number
  compact?: boolean
}) {
  const locale = useLocale()
  const t = useTranslations('SiteView')
  const ratingText = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(rating)
  const countText = new Intl.NumberFormat(locale).format(count)
  const icon = compact ? 'h-3 w-3' : 'h-3.5 w-3.5'
  return (
    <a
      href={googleMapsPlaceUrl(placeId)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('googleRatingLabel', { rating: ratingText, count: countText })}
      className={`inline-flex items-center gap-1 whitespace-nowrap text-gray-600 hover:text-gray-900 ${compact ? 'text-xs' : 'text-sm'}`}
    >
      <svg viewBox="0 0 20 20" className={`${icon} text-amber-400`} fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M10 1.5l2.6 5.6 6.1.7-4.5 4.2 1.2 6L10 15l-5.4 3 1.2-6L1.3 7.8l6.1-.7L10 1.5z" />
      </svg>
      <span className="font-medium text-gray-700">{ratingText}</span>
      <span className="text-gray-500">({countText})</span>
      <GoogleG className={icon} />
    </a>
  )
}
