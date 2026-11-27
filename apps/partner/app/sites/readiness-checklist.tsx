'use client'

import React, { useState } from 'react'
import { useTranslations } from 'next-intl'
import { SiteProps } from '@/types/shared'
import { PROVIDER_LABELS } from '@repo/data/payment-providers/availability'

interface ReadinessItem {
  key: string
  labelKey: string
  met: boolean
  tab: string
  hintKey: string
  /** Interpolated into the hint (payment item: the provider's display name). */
  hintValues?: Record<string, string>
  /** Absolute path to navigate to instead of a site tab (payment item). */
  path?: string
}

function computeMissing(site: SiteProps): ReadinessItem[] {
  const isPaid = site.type === 'paid'
  // Count only (track 020 C2): scalar when the loader provides it, array
  // fallback otherwise.
  const activeItemCount =
    site.activeItemCount ?? (site.inventoryItems?.filter(i => i.status === 'active') ?? []).length

  const all: ReadinessItem[] = [
    {
      key: 'name',
      labelKey: 'siteName',
      met: !!site.name && site.name.trim().length > 0,
      tab: 'general',
      hintKey: 'siteNameHint',
    },
    {
      key: 'location',
      labelKey: 'addLocation',
      met: !!site.locationLat && !!site.locationLng && site.locationLat !== '0' && site.locationLng !== '0',
      tab: 'general',
      hintKey: 'addLocationHint',
    },
    {
      key: 'working-hours',
      labelKey: 'addWorkingHours',
      met: (site.workingHours?.length ?? 0) > 0,
      tab: 'general',
      hintKey: 'addWorkingHoursHint',
    },
    {
      key: 'inventory',
      labelKey: 'addInventory',
      met: activeItemCount > 0,
      tab: 'inventory',
      hintKey: 'addInventoryHint',
    },
    {
      key: 'image',
      labelKey: 'addCoverPhoto',
      met: !!site.image,
      tab: 'content',
      hintKey: 'addCoverPhotoHint',
    },
  ]

  if (isPaid) {
    all.splice(2, 0, {
      key: 'price',
      labelKey: 'basePrice',
      met: !!site.price && site.price > 0,
      tab: 'general',
      hintKey: 'basePriceHint',
    })
    all.splice(3, 0, {
      key: 'vat',
      labelKey: 'vatRate',
      met: site.vat != null && site.vat >= 0,
      tab: 'general',
      hintKey: 'vatRateHint',
    })
  }

  // The EFFECTIVE provider must be ready when any service uses integrated payments
  const hasIntegratedPayments = isPaid
    || site.orderPaymentType === 'paid'
    || site.rentalPaymentType === 'paid'

  if (hasIntegratedPayments) {
    const readiness = site.paymentReadiness
    // No payload readiness (e.g. a caller that did not compute it) -> do not nag falsely.
    if (readiness) {
      const hintKey =
        readiness.nextStep === 'connect'
          ? 'paymentHintConnect'
          : readiness.nextStep === 'wait_review'
            ? 'paymentHintWait'
            : 'paymentHintComplete'
      all.push({
        key: 'payments',
        labelKey: 'connectPayments',
        met: readiness.ready,
        tab: '',
        path: readiness.connectPath,
        hintKey,
        hintValues: { provider: PROVIDER_LABELS[readiness.provider] },
      })
    }
  }

  // No plan (not subscribed): the site can be set up but not go live or take payments.
  if (site.canTakePayments === false) {
    all.push({
      key: 'subscription',
      labelKey: 'subscribe',
      met: false,
      tab: '',
      path: '/account/subscription',
      hintKey: 'subscribeHint',
    })
  }

  return all.filter(item => !item.met)
}

export default function ReadinessChecklist({ site, onNavigate, className }: {
  site: SiteProps
  onNavigate: (path: string) => void
  className?: string
}) {
  const t = useTranslations('ReadinessChecklist')
  const [collapsed, setCollapsed] = useState(false)
  const missing = computeMissing(site)

  if (missing.length === 0) return null

  return (
    <div className={className ?? 'mx-0 mt-3 mb-1'}>
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        className={`w-full flex items-center justify-between px-3 py-2 bg-amber-50 border border-amber-200 hover:bg-amber-100/70 transition-colors ${collapsed ? 'rounded-lg' : 'rounded-t-lg'}`}
      >
        <div className="flex items-center gap-2.5">
          <svg className="w-4 h-4 text-amber-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
          </svg>
          <span className="text-sm font-medium text-amber-800">
            {t('pendingCount', { count: missing.length })}
          </span>
        </div>
        <svg
          className={`w-4 h-4 text-amber-500 transition-transform ${collapsed ? '' : 'rotate-180'}`}
          fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="m19.5 8.25-7.5 7.5-7.5-7.5" />
        </svg>
      </button>

      {!collapsed && (
        <div className="border border-t-0 border-amber-200 rounded-b-lg bg-white divide-y divide-gray-100">
          {missing.map(item => (
            <button
              key={item.key}
              type="button"
              onClick={() => onNavigate(item.path ?? item.tab)}
              className="w-full flex items-center gap-3 px-3 py-2.5 sm:py-2 min-h-[44px] sm:min-h-0 text-left hover:bg-amber-50/50 cursor-pointer transition-colors"
            >
              <svg className="w-4 h-4 text-amber-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <circle cx="12" cy="12" r="9" />
              </svg>
              <div className="min-w-0 flex-1">
                <span className="text-sm text-gray-800 font-medium">{t(item.labelKey)}</span>
                <span className="block sm:inline text-xs text-gray-400 sm:ml-2">{t(item.hintKey, item.hintValues)}</span>
              </div>
              <svg className="w-3.5 h-3.5 text-gray-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
              </svg>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
