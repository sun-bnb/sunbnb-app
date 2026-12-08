'use client'

import React, { useEffect, useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { getRentalRefundQuote, refundRentalBooking } from './actions'

interface Quote {
  amount: number
  guestServiceFee: number
  guestTotal: number
  itemCount: number
}

const eur = (n: number) => `€${n.toFixed(2)}`

/**
 * Confirm dialog for a staff refund of a paid rental. Refunds are always FULL: the amount shown is
 * what the guest gets back (venue amount + service fee, read from the stored values by
 * `getRentalRefundQuote`), and every item under the same payment is cancelled with it.
 * Same chrome as CollectPaymentModal (bottom sheet on mobile, centred card on desktop).
 */
export default function RentalRefundDialog({
  siteId,
  bookingId,
  accessKey,
  onClose,
  onRefunded,
}: {
  siteId: string
  bookingId: string
  accessKey?: string
  onClose: () => void
  onRefunded: () => void
}) {
  const t = useTranslations('RentalBookingCard')
  const [quote, setQuote] = useState<Quote | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [isPending, startTransition] = useTransition()

  useEffect(() => {
    let cancelled = false
    getRentalRefundQuote(siteId, bookingId, accessKey).then((res) => {
      if (cancelled) return
      if (res.status === 'ok') {
        const q = res as unknown as Quote
        setQuote({ amount: q.amount, guestServiceFee: q.guestServiceFee, guestTotal: q.guestTotal, itemCount: q.itemCount })
      } else {
        setError(res.errors?.[0] ?? t('refundFailed'))
      }
    })
    return () => { cancelled = true }
  }, [siteId, bookingId, accessKey, t])

  function confirm() {
    setError(null)
    setNeedsReconnect(false)
    startTransition(async () => {
      const res = await refundRentalBooking(siteId, bookingId, accessKey)
      if (res.status === 'ok') {
        onRefunded()
        onClose()
      } else {
        setError(res.errors?.[0] ?? t('refundFailed'))
        if ((res as { needsReconnect?: boolean }).needsReconnect) setNeedsReconnect(true)
      }
    })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 sm:p-4"
      onClick={e => { if (e.target === e.currentTarget && !isPending) onClose() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="rental-refund-title"
        data-testid="rental-refund-dialog"
        className="bg-white dark:bg-gray-900 dark:text-gray-100 w-full sm:max-w-md sm:rounded-2xl rounded-t-2xl shadow-xl overflow-hidden"
      >
        <div className="px-5 py-3 border-b-2 border-gray-200 dark:border-gray-700">
          <h2 id="rental-refund-title" className="text-xl font-black text-gray-900 dark:text-gray-100">{t('refundTitle')}</h2>
        </div>

        <div className="p-5 space-y-3 text-center">
          {quote && (
            <>
              <div>
                <div className="text-sm font-bold uppercase tracking-wide text-gray-400 dark:text-gray-500">{t('refundAmountLabel')}</div>
                <div data-testid="rental-refund-amount" className="text-4xl font-black tabular-nums">{eur(quote.guestTotal)}</div>
                {quote.guestServiceFee > 0 && (
                  <div className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                    {t('refundIncludesFee', { fee: eur(quote.guestServiceFee) })}
                  </div>
                )}
              </div>
              <p className="text-sm text-gray-600 dark:text-gray-300">{t('refundItems', { count: quote.itemCount })}</p>
            </>
          )}
          {!quote && !error && <p className="text-sm text-gray-400">…</p>}

          {error && (
            <div role="status" className="bg-red-50 border border-red-200 rounded-xl p-3 text-sm text-red-700 dark:bg-red-950/30 dark:border-red-800/40 dark:text-red-400">
              {error}
            </div>
          )}

          {needsReconnect && (
            <button
              onClick={() => {
                const returnTo = encodeURIComponent(window.location.pathname + window.location.search)
                window.location.href = `/api/mollie/authorize?returnTo=${returnTo}`
              }}
              className="block w-full text-center bg-amber-500 text-white font-bold text-base py-3.5 rounded-xl active:bg-amber-600"
            >
              {t('enableRefunds')}
            </button>
          )}

          <div className="flex gap-3 pt-1">
            <button
              onClick={onClose}
              disabled={isPending}
              data-testid="rental-refund-keep"
              className="flex-1 bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-200 font-bold text-base py-3.5 rounded-xl disabled:opacity-50"
            >
              {t('refundKeep')}
            </button>
            <button
              onClick={confirm}
              disabled={isPending || !quote}
              data-testid="rental-refund-confirm"
              className="flex-1 bg-red-500 text-white font-bold text-base py-3.5 rounded-xl active:bg-red-600 disabled:opacity-50"
            >
              {isPending ? '...' : t('refundConfirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
