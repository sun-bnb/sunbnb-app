'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { convertFinalPrice, fixedFeeFor, type FeeRow } from '@/lib/final-price'

/**
 * "Enter the guest's final price" input helper (track 035). Only an input aid: the price field
 * still stores the venue price (final - fee). The fee comes from the site's resolved service fees
 * (never hardcoded); renders nothing for a percentage or absent fee.
 */
export default function FinalPriceHelper({
  serviceFees,
  serviceCode = 'sunbed-rental',
  onPrice,
}: {
  serviceFees: FeeRow[] | undefined
  serviceCode?: string
  /** Receives the venue price to store, as a string (same format the price field uses). */
  onPrice: (_venuePrice: string) => void
}) {
  const t = useTranslations('FinalPriceHelper')
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [error, setError] = useState<'invalid' | 'tooLow' | null>(null)
  const fee = fixedFeeFor(serviceFees, serviceCode)
  if (fee == null) return null

  return (
    <div className="mt-2 text-xs">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="font-medium text-gray-600 underline underline-offset-2 hover:text-gray-900"
      >
        {open ? t('hide') : t('show')}
      </button>
      {open && (
        <div className="mt-2">
          <label className="mb-1 block font-medium text-gray-600">{t('label')}</label>
          <input
            type="number"
            inputMode="decimal"
            className="input w-40"
            value={value}
            placeholder="10"
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              const v = e.target.value
              setValue(v)
              if (v.trim() === '') return setError(null)
              const r = convertFinalPrice(v, fee)
              if (r.ok) {
                setError(null)
                onPrice(r.price)
              } else {
                setError(r.error)
              }
            }}
          />
          {error && (
            <p role="alert" className="mt-1 text-red-600">
              {error === 'tooLow' ? t('tooLow', { fee: fee.toFixed(2) }) : t('invalid')}
            </p>
          )}
          <p className="mt-1 text-gray-500">{t('caveat')}</p>
        </div>
      )}
    </div>
  )
}
