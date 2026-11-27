'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { PRICING_TIERS, DEFAULT_TIER, FEATURED_TIER } from '@repo/data/pricing-tiers'
import { euros } from '@/lib/plan-card-lines'

/**
 * Plan-aware fee notes shown under the price breakdown (site wizard + General tab).
 * Amounts come from PRICING_TIERS; the copy is translated. Card processing is its
 * own line at provider cost, never part of the Sunbnb fee, and guests never pay a
 * fee. A partner who has not subscribed sees the plan's fee and a subscribe link.
 * UI only: the server enforces what each plan may do.
 */
export default function PlanFeeNotes({ tier }: { tier: string }) {
  const t = useTranslations('PlanFees')
  const notSubscribed = (tier as keyof typeof PRICING_TIERS) === DEFAULT_TIER || !(tier in PRICING_TIERS)
  const spec = notSubscribed ? PRICING_TIERS[FEATURED_TIER] : PRICING_TIERS[tier as keyof typeof PRICING_TIERS]

  const fee = spec.perSaleFee === null ? t('feeAgreed') : t('perSale', { fee: euros(spec.perSaleFee) })

  return (
    <div className="mt-2 rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-xs text-gray-600 space-y-1" role="note">
      <p>{fee}</p>
      <p>{t('cashFree')}</p>
      <p>{t('processing')}</p>
      <p>{t('noGuestFee')}</p>
      {notSubscribed && (
        <p className="pt-1 text-amber-700 font-medium">
          {t('subscribeFirst', { plan: spec.name, price: euros(spec.monthlyPrice) })}{' '}
          <Link href="/account/subscription" className="underline underline-offset-2">
            {t('seePlans')}
          </Link>
        </p>
      )}
    </div>
  )
}
