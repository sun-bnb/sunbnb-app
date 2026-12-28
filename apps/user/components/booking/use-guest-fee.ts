'use client'

import { useEffect, useState } from 'react'
import { quoteGuestFee, type GuestFeeQuote, type GuestFeeServiceCode } from '@/app/(app)/sites/[id]/guest-fee-quote'

/**
 * The guest's price breakdown (venue price + Sunbnb service fee = total) for display before the
 * pay step. `null` while loading or when no fee applies / the quote failed: callers then show the
 * venue price alone. The charge itself is always resolved server-side again.
 */
export function useGuestFeeQuote(
  siteId: string | undefined,
  serviceCode: GuestFeeServiceCode,
  venueAmount: number,
): GuestFeeQuote | null {
  const [quote, setQuote] = useState<GuestFeeQuote | null>(null)
  useEffect(() => {
    let live = true
    if (!siteId || !(venueAmount > 0)) {
      setQuote(null)
      return
    }
    quoteGuestFee({ siteId, serviceCode, venueAmount }).then((q) => {
      if (live) setQuote(q)
    })
    return () => {
      live = false
    }
  }, [siteId, serviceCode, venueAmount])
  return quote
}
