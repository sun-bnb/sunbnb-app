'use client'

import { useEffect, useRef, useState } from 'react'
import IosShareIcon from '@mui/icons-material/IosShare'
import { useTranslations } from 'next-intl'

/**
 * Share the venue's canonical URL (track 037 P3a): the native share sheet when
 * the browser has one, otherwise copy the link and say so in a `role="status"`
 * line. `url` is computed on the server so the shared link never carries the
 * visitor's query string or the id/slug alias they happened to arrive on.
 * Nothing touches `navigator` during render, so SSR is safe.
 */
export default function ShareButton({ url, title }: { url: string; title: string }) {
  const t = useTranslations('SiteView')
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  async function share() {
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title, url })
      } catch {
        // dismissed by the user (AbortError) or unsupported payload: nothing to report
      }
      return
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 2500)
    } catch {
      // clipboard blocked (insecure context / permissions): leave the button as is
    }
  }

  return (
    <div className="relative flex items-center">
      <button
        type="button"
        onClick={share}
        className="flex items-center gap-1 rounded-md border border-gray-200 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-ink"
      >
        <IosShareIcon style={{ fontSize: 16 }} aria-hidden="true" />
        {t('venueShare')}
      </button>
      <span
        role="status"
        className={copied ? 'absolute right-0 top-full z-10 mt-1 whitespace-nowrap rounded-md border border-green-200 bg-green-50 px-2 py-1 text-xs text-green-700' : 'sr-only'}
      >
        {copied ? t('venueLinkCopied') : ''}
      </span>
    </div>
  )
}
