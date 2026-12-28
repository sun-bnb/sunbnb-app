'use server'

import { revalidatePath } from 'next/cache'
import { auth } from '@/app/auth'
import { requireSiteOwner } from '@/lib/auth-helpers'
import { validateImageFile, safeBlobKey } from '@/lib/validation'
import prisma from '@repo/data/PrismaCient'
import { put, del } from '@vercel/blob'
import { setSiteCover } from '@/lib/site-images'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { EXT_BY_MIME, isPlaceableMime, processPlacedImage } from '@/lib/image-process'
import {
  SITE_ADDRESS_STREET_MAX,
  SITE_ADDRESS_POSTAL_CODE_MAX,
  SITE_ADDRESS_CITY_MAX,
  isSiteAddressCountry,
} from '@repo/data/site-address'
import { GALLERY_MAX } from '@/lib/gallery'
import { isAmenityKey, normalizeAmenities } from '@repo/data/site-amenities'

const ADDRESS_FIELDS = [
  ['addressStreet', SITE_ADDRESS_STREET_MAX],
  ['addressPostalCode', SITE_ADDRESS_POSTAL_CODE_MAX],
  ['addressCity', SITE_ADDRESS_CITY_MAX],
  ['addressCountry', 2],
] as const
const ADDRESS_LABEL = { addressStreet: 'Street', addressPostalCode: 'Postal code', addressCity: 'City', addressCountry: 'Country' } as const

// ─── Save Content Fields ────────────────────────────────────────────────────

export async function saveContentFields(input: {
  id: string
  description: string
  services: string[]
  /** Venue postal address (track 037 P3b). OPTIONAL: absent = untouched, '' = cleared (NULL). */
  addressStreet?: string
  addressPostalCode?: string
  addressCity?: string
  addressCountry?: string
}): Promise<{ status: string; errors?: string[] }> {
  // Input validation
  if (input.description && input.description.length > 5000) {
    return { status: 'error', errors: ['Description is too long (max 5000 characters)'] }
  }
  if (!Array.isArray(input.services) || input.services.length > 20) {
    return { status: 'error', errors: ['Services must be a list of known amenities'] }
  }
  const unknown = input.services.filter(s => !isAmenityKey(s))
  if (unknown.length > 0) {
    return { status: 'error', errors: [`Unknown service: ${unknown.map(String).slice(0, 3).join(', ').slice(0, 100)}`] }
  }

  const address: Record<string, string | null> = {}
  for (const [key, max] of ADDRESS_FIELDS) {
    const raw = input[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string') return { status: 'error', errors: ['Address fields must be text'] }
    const value = raw.trim()
    if (value.length > max) return { status: 'error', errors: [`${ADDRESS_LABEL[key]} is too long (max ${max} characters)`] }
    if (key === 'addressCountry' && value !== '' && !isSiteAddressCountry(value)) {
      return { status: 'error', errors: ['Unknown country'] }
    }
    address[key] = value === '' ? null : value
  }

  const { error } = await requireSiteOwner(input.id)
  if (error) return { status: 'error', errors: [error] }

  const site = await prisma.site.findFirst({ where: { id: input.id } })
  if (!site) return { status: 'error', errors: ['Site not found'] }

  await prisma.site.update({
    where: { id: input.id },
    data: {
      description: input.description,
      services: normalizeAmenities(input.services),
      ...address,
    },
  })

  revalidatePath('/sites')
  return { status: 'ok' }
}

// ─── Upload Content Image ───────────────────────────────────────────────────

export async function uploadContentImage(
  siteId: string,
  formData: FormData
): Promise<{ status: string; imageUrl?: string; errors?: string[] }> {
  const { error } = await requireSiteOwner(siteId)
  if (error) return { status: 'error', errors: [error] }

  const imageFile = formData.get('image') as File
  if (!imageFile || imageFile.size === 0) {
    return { status: 'error', errors: ['No image provided'] }
  }

  const fileCheck = validateImageFile(imageFile)
  if (!fileCheck.ok) return { status: 'error', errors: [fileCheck.error] }

  const buffer = Buffer.from(await imageFile.arrayBuffer())
  const image = sharp(buffer)
  const metadata = await image.metadata()

  const blob = await put(safeBlobKey(`sites/${siteId}/content`, imageFile), imageFile, { access: 'public' })
  await setSiteCover(
    siteId,
    blob.url,
    metadata.width && metadata.height ? { width: metadata.width, height: metadata.height } : undefined,
  )

  revalidatePath('/sites')
  return { status: 'ok', imageUrl: blob.url }
}

// ─── Gallery (extra photos after the cover; track 037 P3b) ──────────────────

/** Upload size the server accepts; the browser downscales to ~1 MB first (see gallery.ts). */
const GALLERY_MAX_BYTES = 10 * 1024 * 1024

export interface GalleryImage { id: string; url: string; width: number | null; height: number | null; position: number }
type GalleryResult = { status: string; images?: GalleryImage[]; errors?: string[] }

async function listGallery(siteId: string): Promise<GalleryImage[]> {
  return prisma.siteImage.findMany({
    where: { siteId },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: { id: true, url: true, width: true, height: true, position: true },
  })
}

/** The blob path an upload of ours lives under; `del` is only ever called for URLs inside it. */
function isGalleryBlobUrl(siteId: string, url: string): boolean {
  try {
    const { pathname } = new URL(url)
    return pathname.startsWith(`/sites/${siteId}/gallery/`) && !pathname.includes('..')
  } catch {
    return false
  }
}

async function bestEffortDel(url: string): Promise<void> {
  try {
    await del(url)
  } catch {
    // orphaned blob: acceptable, the row is already gone
  }
}

export async function addGalleryImage(siteId: string, formData: FormData): Promise<GalleryResult> {
  const { error } = await requireSiteOwner(siteId)
  if (error) return { status: 'error', errors: [error] }

  const file = formData.get('image')
  if (!(file instanceof File) || file.size === 0) return { status: 'error', errors: ['No image provided'] }
  if (!isPlaceableMime(file.type)) return { status: 'error', errors: ['Use a JPG, PNG or WebP photo'] }
  if (file.size > GALLERY_MAX_BYTES) return { status: 'error', errors: ['Photo is too large (max 10 MB)'] }

  if ((await prisma.siteImage.count({ where: { siteId } })) >= GALLERY_MAX) {
    return { status: 'error', errors: [`You can add up to ${GALLERY_MAX} extra photos`] }
  }

  let processed
  try {
    processed = await processPlacedImage(Buffer.from(await file.arrayBuffer()), file.type)
  } catch {
    return { status: 'error', errors: ['That file could not be read as an image'] }
  }

  const blob = await put(
    `sites/${siteId}/gallery/${randomUUID()}.${EXT_BY_MIME[processed.contentType]}`,
    processed.data,
    { access: 'public', contentType: processed.contentType },
  )

  const last = await prisma.siteImage.findMany({ where: { siteId }, orderBy: { position: 'desc' }, take: 1, select: { position: true } })
  const row = await prisma.siteImage.create({
    data: { siteId, url: blob.url, width: processed.width, height: processed.height, position: (last[0]?.position ?? -1) + 1 },
    select: { id: true },
  })

  // Two uploads racing past the count check above: the later one backs out.
  if ((await prisma.siteImage.count({ where: { siteId } })) > GALLERY_MAX) {
    await prisma.siteImage.delete({ where: { id: row.id, siteId } })
    if (isGalleryBlobUrl(siteId, blob.url)) await bestEffortDel(blob.url)
    return { status: 'error', errors: [`You can add up to ${GALLERY_MAX} extra photos`] }
  }

  revalidatePath('/sites')
  return { status: 'ok', images: await listGallery(siteId) }
}

export async function removeGalleryImage(siteId: string, imageId: string): Promise<GalleryResult> {
  const { error } = await requireSiteOwner(siteId)
  if (error) return { status: 'error', errors: [error] }

  const image = typeof imageId === 'string' ? await prisma.siteImage.findFirst({ where: { id: imageId, siteId }, select: { id: true, url: true } }) : null
  if (!image) return { status: 'error', errors: ['Photo not found'] }

  await prisma.siteImage.delete({ where: { id: image.id, siteId } })
  // Best-effort: a failed blob delete leaves an orphan, never a broken gallery.
  if (isGalleryBlobUrl(siteId, image.url)) await bestEffortDel(image.url)

  revalidatePath('/sites')
  return { status: 'ok', images: await listGallery(siteId) }
}

export async function reorderGalleryImages(siteId: string, orderedIds: string[]): Promise<GalleryResult> {
  const { error } = await requireSiteOwner(siteId)
  if (error) return { status: 'error', errors: [error] }

  if (!Array.isArray(orderedIds) || orderedIds.some(id => typeof id !== 'string')) {
    return { status: 'error', errors: ['Invalid order'] }
  }
  const current = await prisma.siteImage.findMany({ where: { siteId }, select: { id: true } })
  const wanted = new Set(orderedIds)
  if (wanted.size !== orderedIds.length || orderedIds.length !== current.length || current.some(c => !wanted.has(c.id))) {
    return { status: 'error', errors: ['The photo list changed; reload and try again'] }
  }

  await prisma.$transaction(
    orderedIds.map((id, position) => prisma.siteImage.update({ where: { id, siteId }, data: { position } })),
  )

  revalidatePath('/sites')
  return { status: 'ok', images: await listGallery(siteId) }
}
