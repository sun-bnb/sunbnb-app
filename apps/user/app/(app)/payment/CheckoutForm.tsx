'use client'

import logger from '@/utils/logger'

import React from 'react'
import { useTranslations } from 'next-intl'
import { ReservationSummary } from './ReservationItem'
import { BTN_PRIMARY } from '@/components/booking/ui'
import { Reservation } from '../sites/types'
import { trackBeginCheckout } from '@/app/analytics/track'
import { reservationFunnelInput } from '@/app/analytics/reservation'

export function DemoCheckoutForm({
  reservation,
  completeUrl,
}: {
  reservation: Reservation | undefined
  completeUrl: string | undefined
}) {
  const t = useTranslations('Payment')

  logger.debug('demo reservation (checkout)', reservation)

  return (
    <div className="space-y-4 px-4 pb-6 pt-2">
      {reservation && <ReservationSummary reservation={reservation} />}
      <form id="payment-form" className="space-y-3">
        <p className="text-center text-sm font-medium text-brand-ink/70">{t('Demo mode — click Pay now to simulate payment')}</p>
        <button
          type="button"
          className={`${BTN_PRIMARY} w-full`}
          onClick={() => {
            const funnel = reservation && reservationFunnelInput(reservation)
            if (funnel) trackBeginCheckout(funnel)
            const returnUrl = `${process.env.NEXT_PUBLIC_APP_URL}${completeUrl || '/payment/complete'}`
            const payment_intent = reservation?.paymentRef || 'pi_demo12345'
            const payment_intent_client_secret = 'pi_client_secret_demo_12345_secret_67890'
            const paymentCompleteUrl = `${returnUrl}?payment_intent=${payment_intent}&payment_intent_client_secret=${payment_intent_client_secret}`
            window.location.assign(paymentCompleteUrl)
          }}
        >
          {t('Pay now')}
        </button>
      </form>
    </div>
  )
}

export default function CheckoutForm({
  reservation,
  completeUrl,
}: {
  reservation: Reservation | undefined
  completeUrl: string | undefined
}) {
  return (
    <DemoCheckoutForm
      reservation={reservation}
      completeUrl={completeUrl}
    />
  )
}
