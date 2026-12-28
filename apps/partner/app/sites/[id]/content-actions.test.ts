import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth-helpers', () => ({
  requireSiteOwner: vi.fn().mockResolvedValue({ session: null, error: 'Not authenticated' }),
}))

vi.mock('@vercel/blob', () => ({ put: vi.fn(), del: vi.fn() }))
vi.mock('@/lib/image-process', async (orig) => ({ ...(await orig<typeof import('@/lib/image-process')>()), processPlacedImage: vi.fn() }))

import { saveContentFields, addGalleryImage, removeGalleryImage, reorderGalleryImages } from './content-actions'
import { put, del } from '@vercel/blob'
import { processPlacedImage } from '@/lib/image-process'
import { requireSiteOwner } from '@/lib/auth-helpers'
import prisma from '@repo/data/PrismaCient'

const mockOwner = vi.mocked(requireSiteOwner)
const SITE = 'site-1'

beforeEach(() => {
  vi.clearAllMocks()
  mockOwner.mockResolvedValue({ session: { user: { id: 'o' } }, error: null })
  vi.mocked(prisma.site.findFirst).mockResolvedValue({ id: SITE } as never)
  vi.mocked(prisma.site.update).mockResolvedValue({} as never)
})

const updateData = () => vi.mocked(prisma.site.update).mock.calls[0][0].data as Record<string, unknown>

describe('saveContentFields: amenities', () => {
  it('rejects an unknown amenity key without writing', async () => {
    const res = await saveContentFields({ id: SITE, description: '', services: ['wc', 'spa'] })
    expect(res.status).toBe('error')
    expect(prisma.site.update).not.toHaveBeenCalled()
  })

  it('stores the normalised list: deduped, canonical order', async () => {
    const res = await saveContentFields({ id: SITE, description: 'd', services: ['towels', 'wc', 'wc', 'food'] })
    expect(res.status).toBe('ok')
    expect(updateData().services).toEqual(['wc', 'food', 'towels'])
  })

  it('accepts every new key', async () => {
    const res = await saveContentFields({ id: SITE, description: '', services: ['restaurant', 'bar', 'showers', 'changing_rooms', 'wifi', 'parking', 'accessible', 'lifeguard', 'kids_area', 'pool', 'music', 'massage', 'towels'] })
    expect(res.status).toBe('ok')
  })
})

describe('saveContentFields: address', () => {
  const base = { id: SITE, description: '', services: [] as string[] }

  it('address absent is NOT wiped (assistant handler and old callers omit it)', async () => {
    const res = await saveContentFields(base)
    expect(res.status).toBe('ok')
    const data = updateData()
    for (const k of ['addressStreet', 'addressPostalCode', 'addressCity', 'addressCountry']) {
      expect(k in data).toBe(false)
    }
  })

  it('writes the present fields, trimmed; empty string clears to NULL', async () => {
    const res = await saveContentFields({ ...base, addressStreet: '  Calle Mar 5 ', addressPostalCode: '', addressCity: 'Palma', addressCountry: 'ES' })
    expect(res.status).toBe('ok')
    expect(updateData()).toMatchObject({ addressStreet: 'Calle Mar 5', addressPostalCode: null, addressCity: 'Palma', addressCountry: 'ES' })
  })

  it('a partial address leaves the absent fields untouched', async () => {
    await saveContentFields({ ...base, addressCity: 'Palma' })
    const data = updateData()
    expect(data.addressCity).toBe('Palma')
    expect('addressStreet' in data).toBe(false)
  })

  it.each([
    ['addressStreet', 201],
    ['addressPostalCode', 21],
    ['addressCity', 101],
  ])('rejects %s longer than its cap (%s chars)', async (key, n) => {
    const res = await saveContentFields({ ...base, [key]: 'x'.repeat(n) })
    expect(res.status).toBe('error')
    expect(prisma.site.update).not.toHaveBeenCalled()
  })

  it('accepts the cap exactly', async () => {
    expect((await saveContentFields({ ...base, addressStreet: 'x'.repeat(200) })).status).toBe('ok')
  })

  it.each(['XX', 'es', 'ESP'])('rejects country %s', async (c) => {
    expect((await saveContentFields({ ...base, addressCountry: c })).status).toBe('error')
    expect(prisma.site.update).not.toHaveBeenCalled()
  })

  it('rejects a non-string address value', async () => {
    const res = await saveContentFields({ ...base, addressCity: 5 as unknown as string })
    expect(res.status).toBe('error')
  })

  it('still requires the owner', async () => {
    mockOwner.mockResolvedValue({ session: null, error: 'Not authorized' })
    const res = await saveContentFields({ ...base, addressCity: 'x' })
    expect(res.status).toBe('error')
    expect(prisma.site.update).not.toHaveBeenCalled()
  })
})

// ─── Gallery ────────────────────────────────────────────────────────────────

const img = (id: string, position = 0) => ({ id, url: `https://x.public.blob.vercel-storage.com/sites/${SITE}/gallery/${id}.jpg`, width: 1, height: 1, position })
const photo = (type = 'image/jpeg') => {
  const fd = new FormData()
  fd.set('image', new File([new Blob(['abc'], { type })], 'p.jpg', { type }))
  return fd
}

describe('addGalleryImage', () => {
  beforeEach(() => {
    vi.mocked(prisma.siteImage.count).mockResolvedValue(0)
    vi.mocked(prisma.siteImage.findMany).mockResolvedValue([] as never)
    vi.mocked(prisma.siteImage.create).mockResolvedValue({ id: 'new' } as never)
    vi.mocked(processPlacedImage).mockResolvedValue({ data: Buffer.from('x'), contentType: 'image/jpeg', width: 10, height: 5 })
    vi.mocked(put).mockResolvedValue({ url: `https://x.public.blob.vercel-storage.com/sites/${SITE}/gallery/u.jpg` } as never)
  })

  it('requires the site owner: nothing is processed, stored or written', async () => {
    mockOwner.mockResolvedValue({ session: null, error: 'Not authorized' })
    const res = await addGalleryImage(SITE, photo())
    expect(res.status).toBe('error')
    expect(mockOwner).toHaveBeenCalledWith(SITE)
    expect(put).not.toHaveBeenCalled()
    expect(prisma.siteImage.create).not.toHaveBeenCalled()
  })

  it.each(['image/gif', 'image/svg+xml'])('rejects %s (gallery is JPEG/PNG/WebP only)', async (type) => {
    expect((await addGalleryImage(SITE, photo(type))).status).toBe('error')
    expect(put).not.toHaveBeenCalled()
  })

  it('refuses the 13th photo without uploading', async () => {
    vi.mocked(prisma.siteImage.count).mockResolvedValue(12)
    const res = await addGalleryImage(SITE, photo())
    expect(res.status).toBe('error')
    expect(put).not.toHaveBeenCalled()
    expect(prisma.siteImage.create).not.toHaveBeenCalled()
  })

  it('accepts the 12th photo; stores the processed bytes under the site gallery prefix, scoped to the site', async () => {
    vi.mocked(prisma.siteImage.count).mockResolvedValueOnce(11).mockResolvedValueOnce(12)
    vi.mocked(prisma.siteImage.findMany).mockResolvedValueOnce([{ position: 4 }] as never).mockResolvedValue([img('new', 5)] as never)
    const res = await addGalleryImage(SITE, photo())
    expect(res.status).toBe('ok')
    const [path, body] = vi.mocked(put).mock.calls[0]
    expect(path).toMatch(new RegExp(`^sites/${SITE}/gallery/[0-9a-f-]{36}\\.jpg$`))
    expect(body).toEqual(Buffer.from('x'))
    expect(vi.mocked(prisma.siteImage.create).mock.calls[0][0].data).toMatchObject({ siteId: SITE, width: 10, height: 5, position: 5 })
  })

  it('backs out when a racing upload took the last slot', async () => {
    vi.mocked(prisma.siteImage.count).mockResolvedValueOnce(11).mockResolvedValueOnce(13)
    const res = await addGalleryImage(SITE, photo())
    expect(res.status).toBe('error')
    expect(prisma.siteImage.delete).toHaveBeenCalledWith({ where: { id: 'new', siteId: SITE } })
    expect(del).toHaveBeenCalled()
  })
})

describe('removeGalleryImage', () => {
  it('requires the site owner', async () => {
    mockOwner.mockResolvedValue({ session: null, error: 'Not authorized' })
    expect((await removeGalleryImage(SITE, 'a')).status).toBe('error')
    expect(prisma.siteImage.delete).not.toHaveBeenCalled()
  })

  it("never touches another site's image: the lookup is scoped by siteId and a miss deletes nothing", async () => {
    vi.mocked(prisma.siteImage.findFirst).mockResolvedValue(null)
    const res = await removeGalleryImage(SITE, 'foreign')
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.siteImage.findFirst).mock.calls[0][0]?.where).toEqual({ id: 'foreign', siteId: SITE })
    expect(prisma.siteImage.delete).not.toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
  })

  it('deletes the row, then the blob when it sits under the site gallery prefix', async () => {
    const row = img('a')
    vi.mocked(prisma.siteImage.findFirst).mockResolvedValue(row as never)
    vi.mocked(prisma.siteImage.findMany).mockResolvedValue([] as never)
    const res = await removeGalleryImage(SITE, 'a')
    expect(res.status).toBe('ok')
    expect(prisma.siteImage.delete).toHaveBeenCalledWith({ where: { id: 'a', siteId: SITE } })
    expect(del).toHaveBeenCalledWith(row.url)
  })

  it.each([
    ['another site gallery', 'https://x.public.blob.vercel-storage.com/sites/other/gallery/a.jpg'],
    ['the site cover path', `https://x.public.blob.vercel-storage.com/sites/${SITE}/content/a.jpg`],
    ['an external url', 'https://evil.example/sites/site-1/gallery-not/a.jpg'],
    ['not a url', 'sites/site-1/gallery/a.jpg'],
  ])('deletes the row but never the blob for %s', async (_n, url) => {
    vi.mocked(prisma.siteImage.findFirst).mockResolvedValue({ id: 'a', url } as never)
    vi.mocked(prisma.siteImage.findMany).mockResolvedValue([] as never)
    expect((await removeGalleryImage(SITE, 'a')).status).toBe('ok')
    expect(prisma.siteImage.delete).toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
  })

  it('survives a failing blob delete', async () => {
    vi.mocked(prisma.siteImage.findFirst).mockResolvedValue(img('a') as never)
    vi.mocked(prisma.siteImage.findMany).mockResolvedValue([] as never)
    vi.mocked(del).mockRejectedValue(new Error('blob down'))
    expect((await removeGalleryImage(SITE, 'a')).status).toBe('ok')
  })
})

describe('reorderGalleryImages', () => {
  beforeEach(() => {
    vi.mocked(prisma.siteImage.findMany).mockResolvedValue([img('a', 0), img('b', 1), img('c', 2)] as never)
    vi.mocked(prisma.siteImage.update).mockResolvedValue({} as never)
  })

  it('requires the site owner', async () => {
    mockOwner.mockResolvedValue({ session: null, error: 'Not authorized' })
    expect((await reorderGalleryImages(SITE, ['a', 'b', 'c'])).status).toBe('error')
    expect(prisma.siteImage.update).not.toHaveBeenCalled()
  })

  it('writes positions 0..n-1 in the given order, each update scoped by siteId', async () => {
    expect((await reorderGalleryImages(SITE, ['c', 'a', 'b'])).status).toBe('ok')
    const calls = vi.mocked(prisma.siteImage.update).mock.calls.map(c => c[0])
    expect(calls).toEqual([
      { where: { id: 'c', siteId: SITE }, data: { position: 0 } },
      { where: { id: 'a', siteId: SITE }, data: { position: 1 } },
      { where: { id: 'b', siteId: SITE }, data: { position: 2 } },
    ])
  })

  it.each([
    ['a missing id', ['a', 'b']],
    ['an extra (foreign) id', ['a', 'b', 'c', 'foreign']],
    ['a swapped-in foreign id', ['a', 'b', 'foreign']],
    ['a duplicate', ['a', 'a', 'b']],
    ['empty', []],
  ])('rejects %s and writes nothing', async (_n, ids) => {
    expect((await reorderGalleryImages(SITE, ids)).status).toBe('error')
    expect(prisma.siteImage.update).not.toHaveBeenCalled()
  })

  it("loads only this site's images to compare", async () => {
    await reorderGalleryImages(SITE, ['a', 'b', 'c'])
    expect(vi.mocked(prisma.siteImage.findMany).mock.calls[0][0]?.where).toEqual({ siteId: SITE })
  })
})
