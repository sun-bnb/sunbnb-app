import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({ auth: vi.fn() }))
vi.mock('@/app/flags', () => ({ isFlagEnabled: vi.fn().mockResolvedValue(true) }))
vi.mock('@repo/data/email', () => ({ sendEmail: vi.fn() }))
vi.mock('@/app/api/_lib/payment-provider', () => ({ issueRefund: vi.fn() }))
vi.mock('@/app/api/_lib/open-checkout', () => ({ closeOpenCheckout: vi.fn().mockResolvedValue('closed') }))
// Partial-mock core: keep the real pure helpers (isPastCancellationDeadline,
// DEPOSIT_STATUS, status constants) and stub only the DB-coupled writes the
// actions call, so the timeliness branch runs against the real deadline math.
vi.mock('@repo/table-reservations-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/table-reservations-core')>()
  return {
    ...actual,
    cancelTableReservation: vi.fn(),
    refundDeposit: vi.fn(),
    modifyTableReservation: vi.fn(),
    findWaitlistCandidateForFreedReservation: vi.fn(),
    markWaitlistNotified: vi.fn(),
    createCombinationReservation: vi.fn(),
    markDepositHeld: vi.fn(),
  }
})

import prisma from '@repo/data/PrismaCient'
import { auth } from '@/app/auth'
import { isFlagEnabled } from '@/app/flags'
import { issueRefund } from '@/app/api/_lib/payment-provider'
import { closeOpenCheckout } from '@/app/api/_lib/open-checkout'
import {
  cancelTableReservation,
  refundDeposit,
  modifyTableReservation,
  findWaitlistCandidateForFreedReservation,
  createCombinationReservation,
  DEPOSIT_STATUS,
} from '@repo/table-reservations-core'
import { cancelTableBooking, modifyTableBooking, bookCombinationForSite } from './actions'

const mockAuth = vi.mocked(auth)
const ANON_ID = 'anon-1'
const RESERVATION_ID = 'res-1'
const RESTAURANT_ID = 'rest-1'
const HOUR = 60 * 60 * 1000

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null as any)
  vi.mocked(findWaitlistCandidateForFreedReservation).mockResolvedValue(null as any)
})

function reservation(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION_ID,
    restaurantId: RESTAURANT_ID,
    guestEmail: 'guest@example.com',
    guestName: 'Guest',
    from: new Date(Date.now() + 100 * 24 * HOUR),
    to: new Date(Date.now() + 100 * 24 * HOUR + 2 * HOUR),
    partySize: 2,
    specialRequests: null,
    depositStatus: DEPOSIT_STATUS.HELD,
    paymentRef: 'pi_demo_123',
    ...overrides,
  }
}

function restaurant(cancellationDeadlineHours: number | null) {
  vi.mocked(prisma.restaurant.findUnique).mockResolvedValue({
    name: 'Vento',
    slug: 'vento',
    tagline: null,
    cancellationDeadlineHours,
  } as any)
}

describe('cancelTableBooking — deposit refund timeliness', () => {
  it('refunds a held deposit when canceled before the deadline', async () => {
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ from: new Date(Date.now() + 100 * 24 * HOUR) }),
    } as any)
    restaurant(24)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)

    expect(res.status).toBe('ok')
    expect(issueRefund).toHaveBeenCalledWith('pi_demo_123')
    expect(refundDeposit).toHaveBeenCalledWith(RESERVATION_ID)
  })

  it('forfeits the deposit (no refund) when canceled after the deadline', async () => {
    // 24h deadline, booking starts in 1h → past the cancellation deadline.
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ from: new Date(Date.now() + 1 * HOUR) }),
    } as any)
    restaurant(24)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)

    expect(res.status).toBe('ok')
    expect(issueRefund).not.toHaveBeenCalled()
    expect(refundDeposit).not.toHaveBeenCalled()
  })

  it('always refunds when no cancellation deadline is configured', async () => {
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ from: new Date(Date.now() + 1 * HOUR) }),
    } as any)
    restaurant(null)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)

    expect(res.status).toBe('ok')
    expect(issueRefund).toHaveBeenCalledWith('pi_demo_123')
    expect(refundDeposit).toHaveBeenCalledWith(RESERVATION_ID)
  })

  it('does not attempt a refund when no deposit is held', async () => {
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ depositStatus: 'none', paymentRef: null }),
    } as any)
    restaurant(24)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)

    expect(res.status).toBe('ok')
    expect(issueRefund).not.toHaveBeenCalled()
    expect(refundDeposit).not.toHaveBeenCalled()
  })

  it('surfaces the core error and never refunds when the cancel itself fails', async () => {
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'error',
      errors: ['Not authorized'],
    } as any)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)

    expect(res.status).toBe('error')
    expect(res.errors).toEqual(['Not authorized'])
    expect(issueRefund).not.toHaveBeenCalled()
  })
})

describe('cancelTableBooking — refunds on every rail, failures surfaced (track 036 M8)', () => {
  it.each(['tr_mollie1', 'stripe_cs_abc', 'vso_1234567890123456'])(
    'refunds a held %s deposit through the neutral issueRefund',
    async (ref) => {
      vi.mocked(issueRefund).mockResolvedValue(undefined)
      vi.mocked(cancelTableReservation).mockResolvedValue({
        status: 'ok',
        reservation: reservation({ paymentRef: ref }),
      } as any)
      restaurant(null)

      const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)
      expect(res.status).toBe('ok')
      expect(issueRefund).toHaveBeenCalledWith(ref)
      expect(refundDeposit).toHaveBeenCalledWith(RESERVATION_ID)
    },
  )

  it('a FAILED deposit refund is returned as an error (not swallowed) and the deposit stays HELD', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(issueRefund).mockRejectedValueOnce(new Error('Stripe refused'))
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ paymentRef: 'stripe_cs_abc' }),
    } as any)
    restaurant(null)

    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('deposit refund failed')
    expect(refundDeposit).not.toHaveBeenCalled()
  })
})

describe('cancelTableBooking — deposit checkout still open (pending_payment)', () => {
  const pending = (overrides: Record<string, unknown> = {}) =>
    vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue({
      userId: null,
      anonId: ANON_ID,
      status: 'pending_payment',
      depositStatus: DEPOSIT_STATUS.PENDING,
      paymentRef: 'tr_open1',
      ...overrides,
    } as any)

  beforeEach(() => {
    vi.mocked(cancelTableReservation).mockResolvedValue({
      status: 'ok',
      reservation: reservation({ depositStatus: DEPOSIT_STATUS.NONE, paymentRef: null }),
    } as any)
    restaurant(24)
  })

  it('closes the open checkout BEFORE the cancel, so a late payment is refunded instead of reviving the booking', async () => {
    pending()
    await cancelTableBooking(RESERVATION_ID, ANON_ID)
    expect(closeOpenCheckout).toHaveBeenCalledWith('table-deposit', [RESERVATION_ID])
    expect(vi.mocked(closeOpenCheckout).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(cancelTableReservation).mock.invocationCallOrder[0]!,
    )
  })

  it('a stranger cannot abandon someone else\'s checkout (ownership first)', async () => {
    pending({ anonId: 'someone-else' })
    await cancelTableBooking(RESERVATION_ID, ANON_ID)
    expect(closeOpenCheckout).not.toHaveBeenCalled()
  })

  it('no checkout started (no ref) -> nothing to close', async () => {
    pending({ paymentRef: null })
    await cancelTableBooking(RESERVATION_ID, ANON_ID)
    expect(closeOpenCheckout).not.toHaveBeenCalled()
  })

  it('a provider error while closing does not block the cancel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    pending()
    vi.mocked(closeOpenCheckout).mockRejectedValueOnce(new Error('down'))
    const res = await cancelTableBooking(RESERVATION_ID, ANON_ID)
    expect(res.status).toBe('ok')
    expect(cancelTableReservation).toHaveBeenCalled()
  })
})

describe('modifyTableBooking', () => {
  it('rejects when the caller has no identity (no session, no anonId)', async () => {
    const res = await modifyTableBooking({ reservationId: RESERVATION_ID, partySize: 4 })

    expect(res.status).toBe('error')
    expect(res.errors).toEqual(['Not authorized'])
    expect(modifyTableReservation).not.toHaveBeenCalled()
  })

  it('forwards parsed dates + identity to core and surfaces a late-modify rejection', async () => {
    // The deadline gate lives in core.modifyTableReservation; the action must
    // pass the change through faithfully and relay the rejection.
    vi.mocked(modifyTableReservation).mockResolvedValue({
      status: 'error',
      errors: ['Too late to modify this booking online — please contact the restaurant.'],
    } as any)
    const from = '2026-06-01T18:00:00.000Z'
    const to = '2026-06-01T20:00:00.000Z'

    const res = await modifyTableBooking({
      reservationId: RESERVATION_ID,
      fromIso: from,
      toIso: to,
      partySize: 4,
      tableId: 'table-9',
      anonId: ANON_ID,
    })

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Too late')
    expect(modifyTableReservation).toHaveBeenCalledWith(
      RESERVATION_ID,
      { from: new Date(from), to: new Date(to), partySize: 4, tableId: 'table-9' },
      { userId: null, anonId: ANON_ID },
    )
  })
})

// ── bookCombinationForSite ────────────────────────────────────────────────────

const COMBINATION_ID = 'combo-1'
const FROM_ISO = '2026-08-01T18:00:00.000Z'
const TO_ISO = '2026-08-01T20:00:00.000Z'

function comboInput(overrides: Record<string, unknown> = {}) {
  return {
    siteId: 'site-1',
    combinationId: COMBINATION_ID,
    fromIso: FROM_ISO,
    toIso: TO_ISO,
    partySize: 8,
    guestName: 'Guest',
    guestEmail: 'guest@example.com',
    guestPhone: null,
    specialRequests: null,
    anonId: ANON_ID,
    ...overrides,
  }
}

describe('bookCombinationForSite', () => {
  it('returns feature_disabled when the restaurants flag is off', async () => {
    vi.mocked(isFlagEnabled).mockResolvedValueOnce(false)

    const res = await bookCombinationForSite(comboInput())

    expect(res.status).toBe('error')
    expect((res as { status: 'error'; errors: string[] }).errors).toContain('feature_disabled')
    expect(createCombinationReservation).not.toHaveBeenCalled()
  })

  it('returns an error when the site has no linked restaurant', async () => {
    // site.findUnique returns null restaurantId
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ restaurantId: null } as any)

    const res = await bookCombinationForSite(comboInput())

    expect(res.status).toBe('error')
    expect((res as { status: 'error'; errors: string[] }).errors).toContain(
      'Restaurant not found for this site',
    )
    expect(createCombinationReservation).not.toHaveBeenCalled()
  })

  it('forwards the combination booking to core and returns the reservationId on success', async () => {
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ restaurantId: RESTAURANT_ID } as any)
    vi.mocked(prisma.restaurant.findUnique).mockResolvedValue({
      id: RESTAURANT_ID,
      name: 'Vento',
      slug: 'vento',
      tagline: null,
    } as any)
    vi.mocked(createCombinationReservation).mockResolvedValue({
      status: 'ok',
      reservation: {
        id: RESERVATION_ID,
        guestEmail: 'guest@example.com',
        guestName: 'Guest',
        from: new Date(FROM_ISO),
        to: new Date(TO_ISO),
        partySize: 8,
        specialRequests: null,
      },
    } as any)

    const res = await bookCombinationForSite(comboInput())

    expect(res.status).toBe('ok')
    expect((res as { status: 'ok'; reservationId: string }).reservationId).toBe(RESERVATION_ID)
    expect(createCombinationReservation).toHaveBeenCalledWith(
      expect.objectContaining({
        restaurantId: RESTAURANT_ID,
        combinationId: COMBINATION_ID,
        partySize: 8,
        guestEmail: 'guest@example.com',
      }),
    )
  })
})
