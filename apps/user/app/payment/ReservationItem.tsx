'use client'

import Divider from '@mui/material/Divider'
import dayjs from 'dayjs'
import { useTranslations } from 'next-intl'
import { Reservation } from '../sites/types'
import { useGuestFeeQuote } from '@/components/booking/use-guest-fee'


export default function ReservationItem({
  reservation
} : {
  reservation: Reservation
}) {


  const t = useTranslations('Payment')
  // Track 035: venue price + Sunbnb service fee = total, shown before the pay step.
  const venue = reservation.paymentAmount ?? 0
  const quote = useGuestFeeQuote(reservation.site?.id, 'sunbed-rental', venue)
  const dateRangeFrom = dayjs(reservation.from).format('ddd, D MMM YYYY')
  const dateRangeTo = dayjs(reservation.to).format('ddd, D MMM YYYY')

  return (
    <div className="px-1 align-center mt-2 pb-1 text-black">
      <div className="text-md">
        <div className="flex">
          <div className="mr-1">{dateRangeFrom}</div>
          <div>-</div>
          <div className="ml-1">{dateRangeTo}</div>
        </div>
      </div>
      <Divider>
      </Divider>
      <div className="text-right text-sm">
        {quote && quote.fee > 0 && (
          <>
            <div className="text-gray-600">{t('Subtotal')}: {quote.venueAmount.toFixed(2)} €</div>
            <div className="text-gray-600">{t('Sunbnb service fee')}: {quote.fee.toFixed(2)} €</div>
          </>
        )}
        <b>{t('Total')}: {(quote?.guestTotal ?? venue).toFixed(2)} €</b>
      </div>
    </div>
  )

}