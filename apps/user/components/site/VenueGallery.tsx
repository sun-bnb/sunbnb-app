'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Image from 'next/image'
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft'
import ChevronRightIcon from '@mui/icons-material/ChevronRight'
import { useTranslations } from 'next-intl'
import type { GalleryImage } from '@/app/(app)/sites/venue-content'

/**
 * Photo gallery of the standard venue page (track 037 P3b). A CSS scroll-snap
 * strip: every slide is in the server HTML and the strip scrolls natively
 * (touch, trackpad, arrow keys on the focused strip) with no JS. The prev/next
 * buttons are an enhancement added after hydration and the position is read
 * with an IntersectionObserver, so SSR and the first client render match.
 * A single photo renders as a plain 3:2 frame without any carousel chrome.
 */
export default function VenueGallery({ images, venueName }: { images: GalleryImage[]; venueName: string }) {
  const t = useTranslations('SiteView')
  const total = images.length
  const stripRef = useRef<HTMLDivElement>(null)
  const [enhanced, setEnhanced] = useState(false)
  const [current, setCurrent] = useState(0)

  useEffect(() => {
    setEnhanced(true)
    const strip = stripRef.current
    if (!strip || typeof IntersectionObserver === 'undefined') return
    const slides = Array.from(strip.children) as HTMLElement[]
    const observer = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          if (e.isIntersecting) setCurrent(slides.indexOf(e.target as HTMLElement))
        }
      },
      { root: strip, threshold: 0.6 },
    )
    slides.forEach(s => observer.observe(s))
    return () => observer.disconnect()
  }, [total])

  const goTo = useCallback((index: number) => {
    const strip = stripRef.current
    const slide = strip?.children[index] as HTMLElement | undefined
    if (!strip || !slide) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    strip.scrollTo({ left: slide.offsetLeft - strip.offsetLeft, behavior: reduce ? 'auto' : 'smooth' })
  }, [])

  const alt = (img: GalleryImage, i: number) => img.alt || t('venueGalleryPhoto', { name: venueName, n: i + 1 })
  const sizes = '(min-width: 1024px) 720px, 100vw'

  if (total === 1) {
    return (
      <div className="relative aspect-3/2 w-full">
        <Image fill priority sizes={sizes} src={images[0]!.url} alt={alt(images[0]!, 0)} className="object-cover lg:rounded-xl" />
      </div>
    )
  }

  const btn =
    'absolute top-1/2 z-10 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-black/40 text-white backdrop-blur-xs transition-colors hover:bg-black/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-0'

  return (
    <div role="region" aria-roledescription="carousel" aria-label={t('venueGalleryLabel')} className="relative">
      <div
        ref={stripRef}
        tabIndex={0}
        className="flex snap-x snap-mandatory overflow-x-auto scroll-smooth motion-reduce:scroll-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-ink"
      >
        {images.map((img, i) => (
          <div
            key={img.url}
            role="group"
            aria-roledescription="slide"
            aria-label={t('venueGallerySlide', { n: i + 1, total })}
            className="relative aspect-3/2 w-full shrink-0 snap-center"
          >
            <Image
              fill
              priority={i === 0}
              loading={i === 0 ? undefined : 'lazy'}
              sizes={sizes}
              src={img.url}
              alt={alt(img, i)}
              className="object-cover"
            />
          </div>
        ))}
      </div>
      {enhanced && (
        <>
          <button type="button" aria-label={t('venueGalleryPrev')} disabled={current === 0} onClick={() => goTo(current - 1)} className={`${btn} left-3`}>
            <ChevronLeftIcon style={{ fontSize: 22 }} aria-hidden="true" />
          </button>
          <button type="button" aria-label={t('venueGalleryNext')} disabled={current === total - 1} onClick={() => goTo(current + 1)} className={`${btn} right-3`}>
            <ChevronRightIcon style={{ fontSize: 22 }} aria-hidden="true" />
          </button>
        </>
      )}
      <div
        aria-live="polite"
        className="pointer-events-none absolute bottom-3 right-3 rounded-full bg-black/40 px-2.5 py-1 text-xs font-medium tabular-nums text-white backdrop-blur-xs"
      >
        {t('venueGalleryCounter', { current: current + 1, total })}
      </div>
    </div>
  )
}
