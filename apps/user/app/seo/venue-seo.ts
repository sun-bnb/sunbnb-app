import { cache } from 'react'
import prisma from '@repo/data/PrismaCient'
import { isSiteDiscoverable } from '@/service/siteService'

/**
 * The lightweight venue read behind metadata + JSON-LD. Wrapped in React
 * `cache()` so `generateMetadata` and the page share ONE lookup per request
 * (the page's own `getSite` is a much heavier, user-dependent query).
 */
export const getVenueSeo = cache(async (idOrSlug: string) => {
  const site = await prisma.site.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    select: {
      id: true,
      slug: true,
      name: true,
      description: true,
      image: true,
      addressStreet: true,
      addressPostalCode: true,
      addressCity: true,
      addressCountry: true,
      images: {
        select: { url: true, width: true, height: true, alt: true },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      },
      locationLat: true,
      locationLng: true,
      price: true,
      workingHours: { select: { day: true, openTime: true, closeTime: true } },
    },
  })
  if (!site) return null
  return { ...site, discoverable: await isSiteDiscoverable(site.id) }
})
