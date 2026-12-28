'use client'

import { useEffect, useRef, useState } from 'react'
import { APIProvider, useMapsLibrary } from '@vis.gl/react-google-maps'
import { isGooglePlaceId } from '@repo/data/google-place-id'
import logger from '@/utils/logger'

/**
 * Live Google rating via the Places UI Kit compact element (track 037).
 * Google renders the rating + attribution itself — we never fetch or draw the
 * rating (EEA terms). Fails soft: nothing is visible until `gmp-load`, and the
 * element is removed on `gmp-error` (API not enabled for the key, bad place ID,
 * network). The Maps loader is shared with the sunbed map (same apiKey).
 */
function RatingElement({ placeId }: { placeId: string }) {
  const placesLib = useMapsLibrary('places')
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const hostRef = useRef<HTMLDivElement | null>(null)

  // The gmp-* elements are built with the DOM API, not JSX: React 19 assigns
  // custom-element props as PROPERTIES, and Google's `orientation` property
  // rejects the attribute spelling ("horizontal") with an InvalidValueError
  // that would reach the page's error boundary. Attributes are the documented
  // HTML contract, and the try/catch keeps any Google-side throw off the page.
  useEffect(() => {
    const host = hostRef.current
    if (!placesLib || !host) return
    setState('loading')
    const fail = (reason: string) => {
      logger.debug('GoogleRating: hiding rating', { placeId, reason })
      setState('failed')
    }
    // Events from an element this effect has already torn down (StrictMode's
    // double mount, a placeId change) must not mark the live one as failed.
    let stale = false
    let el: HTMLElement
    try {
      el = document.createElement('gmp-place-details-compact')
      el.setAttribute('orientation', 'horizontal')
      el.style.border = 'none'
      el.style.colorScheme = 'light'
      el.style.setProperty('--gmp-mat-color-surface', 'transparent')
      el.style.setProperty('--gmp-mat-color-on-surface', '#4b5563')
      el.style.setProperty('--gmp-mat-color-on-surface-variant', '#6b7280')
      el.style.setProperty('--gmp-mat-font-family', 'inherit')
      const request = document.createElement('gmp-place-details-place-request')
      request.setAttribute('place', placeId)
      const attribution = document.createElement('gmp-place-attribution')
      attribution.setAttribute('light-scheme-color', 'gray')
      attribution.setAttribute('dark-scheme-color', 'white')
      el.append(request, document.createElement('gmp-place-rating'), attribution)
      el.addEventListener('gmp-load', () => { if (!stale) setState('loaded') })
      el.addEventListener('gmp-error', () => { if (!stale) fail('gmp-error') })
      host.replaceChildren(el)
    } catch (e) {
      fail(e instanceof Error ? e.message : 'element setup threw')
      return
    }
    return () => { stale = true; el.remove() }
  }, [placesLib, placeId])

  if (!placesLib || state === 'failed') return null

  // Collapsed (h-0, clipped) until Google confirms the load, so a failure never
  // shifts the page. Cosmetics only via supported custom properties.
  return (
    <div
      ref={hostRef}
      className={state === 'loaded' ? 'pt-2' : 'h-0 overflow-hidden'}
      aria-hidden={state !== 'loaded'}
    />
  )
}

export default function GoogleRating({ placeId, apiKey }: { placeId: string; apiKey: string }) {
  if (!isGooglePlaceId(placeId) || !apiKey) return null
  const SafeAPIProvider = APIProvider as unknown as React.ComponentType<any>
  return (
    <SafeAPIProvider apiKey={apiKey}>
      <RatingElement placeId={placeId} />
    </SafeAPIProvider>
  )
}
