'use client'

import { useEffect, useRef, useState } from 'react'
import { useLocale } from 'next-intl'
import { isGooglePlaceId } from '@repo/data/google-place-id'
import { RATING_FRAME_MESSAGE } from '@/app/frames/google-rating/frame-html'

/** Bounds for the height the frame reports, so a bad message cannot stretch the page. */
const MAX_FRAME_HEIGHT = 200

/**
 * Live Google rating via the Places UI Kit compact element (track 037). Google renders the rating
 * + attribution itself — we never fetch or draw the rating (EEA terms).
 *
 * The element lives in a same-origin frame (`/frames/google-rating`) because a page loads Maps
 * once, with one key, and the rating needs a key whose project has Places UI Kit enabled — not
 * necessarily the key the sunbed map uses. Fails soft: the frame is collapsed until it reports
 * `loaded`, and removed when it reports `failed`.
 */
export default function GoogleRating({ placeId }: { placeId: string }) {
  const locale = useLocale()
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const [state, setState] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const [height, setHeight] = useState(0)
  // Google's info dialog opens inside the frame: while it is up the frame covers the viewport.
  const [dialogOpen, setDialogOpen] = useState(false)
  const valid = isGooglePlaceId(placeId)

  useEffect(() => {
    if (!valid) return
    setState('loading')
    setDialogOpen(false)
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      if (event.source !== frameRef.current?.contentWindow) return
      const data = event.data
      if (!data || data.type !== RATING_FRAME_MESSAGE) return
      if (data.state === 'dialog-open') {
        // Tell the frame where it sat, so the rating does not move under the dialog's backdrop.
        const rect = frameRef.current?.getBoundingClientRect()
        if (rect) {
          frameRef.current?.contentWindow?.postMessage(
            { type: RATING_FRAME_MESSAGE, state: 'offset', x: rect.left, y: rect.top },
            window.location.origin,
          )
        }
        setDialogOpen(true)
      } else if (data.state === 'dialog-closed') {
        setDialogOpen(false)
      } else if (data.state === 'failed') {
        setState('failed')
      } else if (data.state === 'loaded' && Number.isFinite(data.height) && data.height > 0) {
        setHeight(Math.min(Math.ceil(data.height), MAX_FRAME_HEIGHT))
        setState('loaded')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [placeId, valid])

  if (!valid || state === 'failed') return null

  // `v` busts copies of the frame document cached before a layout change; bump it with one.
  const src = `/frames/google-rating?place=${encodeURIComponent(placeId)}&lang=${encodeURIComponent(locale)}&v=2`
  // Collapsed (h-0, clipped) until Google confirms the load, so a failure never shifts the page.
  // The wrapper keeps the rating's height while the frame is lifted over the page for the dialog.
  return (
    <div
      className={state === 'loaded' ? '-ml-3 pt-2' : 'h-0 overflow-hidden'}
      aria-hidden={state !== 'loaded'}
    >
      <div style={state === 'loaded' ? { height } : undefined}>
        <iframe
          ref={frameRef}
          src={src}
          title="Google Maps rating"
          className={dialogOpen
            ? 'fixed inset-0 z-[1000] block h-screen w-screen border-0'
            : 'block w-full max-w-[500px] border-0'}
          style={{ height: dialogOpen ? undefined : state === 'loaded' ? height : 120, colorScheme: 'light' }}
        />
      </div>
    </div>
  )
}
