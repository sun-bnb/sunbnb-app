import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import prisma from '@repo/data/PrismaCient'
import {
  fetchGoogleRating,
  refreshGoogleRatingIfStale,
  resetGoogleRatingAttempts,
  NO_RATING,
  RETRY_AFTER_FAILURE_MS,
} from '@/service/googleRatingService'

const PLACE = 'ChIJN1t_tDeuEmsRUsoyG83frY4'
const update = prisma.site.update as unknown as ReturnType<typeof vi.fn>
const fetchMock = vi.fn()

const stale = { id: 'site-1', googlePlaceId: PLACE, googleRatingPlaceId: null, googleRatingFetchedAt: null }
const ok = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body })

beforeEach(() => {
  vi.clearAllMocks()
  resetGoogleRatingAttempts()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GOOGLE_MAPS_API_KEY', 'secret-key')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('fetchGoogleRating', () => {
  it('asks Places API (New) for only rating fields, key in a header not the URL', async () => {
    fetchMock.mockResolvedValue(ok({ rating: 4.2, userRatingCount: 1230 }))
    expect(await fetchGoogleRating(PLACE)).toEqual({ rating: 4.2, count: 1230 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`https://places.googleapis.com/v1/places/${PLACE}`)
    expect(url).not.toContain('secret-key')
    expect(init.headers['X-Goog-Api-Key']).toBe('secret-key')
    expect(init.headers['X-Goog-FieldMask']).toBe('rating,userRatingCount')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })
  it('never calls Google for a malformed place id or a missing key', async () => {
    expect(await fetchGoogleRating('bad id<x>')).toBeNull()
    vi.stubEnv('GOOGLE_MAPS_API_KEY', '')
    expect(await fetchGoogleRating(PLACE)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('returns NO_RATING for a place without a rating, null on errors and junk', async () => {
    fetchMock.mockResolvedValueOnce(ok({}))
    expect(await fetchGoogleRating(PLACE)).toBe(NO_RATING)
    fetchMock.mockResolvedValueOnce(ok({}, 403))
    expect(await fetchGoogleRating(PLACE)).toBeNull()
    fetchMock.mockResolvedValueOnce(ok({ rating: 4.2 }))
    expect(await fetchGoogleRating(PLACE)).toBeNull()
    fetchMock.mockResolvedValueOnce(ok({ rating: 9, userRatingCount: 3 }))
    expect(await fetchGoogleRating(PLACE)).toBeNull()
    fetchMock.mockRejectedValueOnce(new Error('timeout'))
    expect(await fetchGoogleRating(PLACE)).toBeNull()
  })
})

describe('refreshGoogleRatingIfStale', () => {
  it('does nothing while the snapshot is fresh', async () => {
    await refreshGoogleRatingIfStale({ ...stale, googleRatingPlaceId: PLACE, googleRatingFetchedAt: new Date() })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })
  it('does nothing without a valid place id', async () => {
    await refreshGoogleRatingIfStale({ ...stale, googlePlaceId: null })
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('fetches and stores the four columns when stale', async () => {
    fetchMock.mockResolvedValue(ok({ rating: 4.5, userRatingCount: 80 }))
    await refreshGoogleRatingIfStale(stale)
    expect(update).toHaveBeenCalledWith({
      where: { id: 'site-1' },
      data: {
        googleRating: 4.5,
        googleRatingCount: 80,
        googleRatingFetchedAt: expect.any(Date),
        googleRatingPlaceId: PLACE,
      },
    })
  })
  it('refetches when the snapshot belongs to another place id', async () => {
    fetchMock.mockResolvedValue(ok({ rating: 4, userRatingCount: 5 }))
    await refreshGoogleRatingIfStale({ ...stale, googleRatingPlaceId: 'ChIJother_place_id_0000', googleRatingFetchedAt: new Date() })
    expect(update).toHaveBeenCalledOnce()
  })
  it('stores nulls (with a fresh stamp) when Google has no rating', async () => {
    fetchMock.mockResolvedValue(ok({}))
    await refreshGoogleRatingIfStale(stale)
    expect(update).toHaveBeenCalledWith({
      where: { id: 'site-1' },
      data: { googleRating: null, googleRatingCount: null, googleRatingFetchedAt: expect.any(Date), googleRatingPlaceId: PLACE },
    })
  })
  it('does not throw or write when Google fails, and retries at most every 10 minutes', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue(ok({}, 500))
    await expect(refreshGoogleRatingIfStale(stale)).resolves.toBeUndefined()
    await refreshGoogleRatingIfStale(stale)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(update).not.toHaveBeenCalled()
    vi.advanceTimersByTime(RETRY_AFTER_FAILURE_MS + 1)
    await refreshGoogleRatingIfStale(stale)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('swallows a database error', async () => {
    fetchMock.mockResolvedValue(ok({ rating: 4, userRatingCount: 5 }))
    update.mockRejectedValueOnce(new Error('db down'))
    await expect(refreshGoogleRatingIfStale(stale)).resolves.toBeUndefined()
  })
})
