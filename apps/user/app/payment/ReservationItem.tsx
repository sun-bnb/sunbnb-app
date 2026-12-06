'use client'

import React from 'react'
import { useTranslations } from 'next-intl'
import { Reservation } from '../sites/types'
import { useGuestFeeQuote } from '@/components/booking/use-guest-fee'
import { formatEuro, formatStay, stayDays, sunbedLabels } from './summary'

/**
 * The pay-step order summary, one card: what is being bought (venue, dates, sunbeds), then the
 * price as rows — venue price + Sunbnb service fee = total (track 035, EU drip-pricing rule).
 * Money comes from `useGuestFeeQuote` / `reservation.paymentAmount` exactly as before; with no
 * fee (waived, or no quote) only the total row is shown.
 *
 * `showDetails={false}` renders the price rows alone: the QR/POS pay step passes its own
 * `preview` (date, seat numbers) and still must not show the venue price without the fee.
 * Every field is optional at this step, so each row degrades by being left out.
 */
export function ReservationSummary({
  reservation,
  showDetails = true,
}: {
  reservation: Reservation
  showDetails?: boolean
}) {
  const t = useTranslations('Payment')
  const venue = reservation.paymentAmount ?? 0
  const quote = useGuestFeeQuote(reservation.site?.id, 'sunbed-rental', venue)

  const venueName = reservation.site?.name?.trim() || null
  const stay = formatStay(reservation.from, reservation.to)
  const days = stayDays(reservation.from, reservation.to)
  const labels = sunbedLabels(reservation.items)
  const beds = labels.length

  const daysText = days ? t('daysCount', { count: days }) : null
  const bedsText = beds > 0 ? t('sunbedsCount', { count: beds }) : null
  const hasDetails = showDetails && (venueName || stay || bedsText)
  const showFee = !!quote && quote.fee > 0
  const subtotalLabel = bedsText && daysText ? t('sunbedsTimesDays', { sunbeds: bedsText, days: daysText }) : t('Subtotal')

  return (
    <section
      aria-label={t('Order summary')}
      className="rounded-2xl bg-white px-4 py-4 text-brand-ink ring-1 ring-brand-ink/[0.07]"
    >
      {hasDetails && (
        <>
          {venueName && <h2 className="text-lg font-semibold leading-snug">{venueName}</h2>}
          <dl className={`space-y-3 text-sm ${venueName ? 'mt-3' : ''}`}>
            {stay && (
              <div className="flex items-start justify-between gap-4">
                <dt className="text-brand-ink/70">{t('Date')}</dt>
                <dd className="text-right font-medium">
                  {stay}
                  {daysText && <span className="block text-xs font-normal text-brand-ink/70">{daysText}</span>}
                </dd>
              </div>
            )}
            {bedsText && (
              <div className="flex items-start justify-between gap-4">
                <dt className="text-brand-ink/70">{t('Sunbeds')}</dt>
                <dd className="text-right font-medium">
                  {bedsText}
                  <span className="block text-xs font-normal text-brand-ink/70">{labels.join(', ')}</span>
                </dd>
              </div>
            )}
          </dl>
          <hr className="my-4 border-brand-ink/10" />
        </>
      )}
      <dl className="space-y-2 text-sm">
        {showFee && quote && (
          <>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-brand-ink/70">{subtotalLabel}</dt>
              <dd className="tabular-nums">{formatEuro(quote.venueAmount)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-brand-ink/70">{t('Sunbnb service fee')}</dt>
              <dd className="tabular-nums">{formatEuro(quote.fee)}</dd>
            </div>
          </>
        )}
        <div
          className={`flex items-baseline justify-between gap-4 text-base font-semibold ${showFee ? 'border-t border-brand-ink/10 pt-3' : ''}`}
        >
          <dt>{t('Total')}</dt>
          <dd className="text-lg tabular-nums">{formatEuro(quote?.guestTotal ?? venue)}</dd>
        </div>
      </dl>
    </section>
  )
}

/**
 * What every pay step renders above its button. A caller-supplied `preview` (QR/POS) replaces
 * the detail rows; the price card always follows it.
 */
export function PaySummary({
  reservation,
  preview,
}: {
  reservation: Reservation
  preview?: React.ReactNode
}) {
  if (!preview) return <ReservationSummary reservation={reservation} />
  return (
    <>
      {preview}
      <ReservationSummary reservation={reservation} showDetails={false} />
    </>
  )
}

/** The price rows alone (kept for importers that only need the totals). */
export function ReservationTotals({ reservation }: { reservation: Reservation }) {
  return <ReservationSummary reservation={reservation} showDetails={false} />
}

export default function ReservationItem({ reservation }: { reservation: Reservation }) {
  return <ReservationSummary reservation={reservation} />
}
