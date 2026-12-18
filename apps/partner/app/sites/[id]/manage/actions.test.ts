import { describe, it, expect, vi, beforeEach } from 'vitest'
import { siteDayBounds } from '@repo/data/site-day'

vi.mock('@repo/data/payment', () => ({
  processConfirmedReservation: vi.fn().mockResolvedValue(undefined),
  processCashRentalBooking: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/refund-payment', () => ({
  refundPaymentFull: vi.fn().mockResolvedValue({ status: 'ok', alreadyRefunded: false }),
}))

// Mock the conflict guards — the real implementations use $transaction + FOR UPDATE
// which the PrismaCient mock cannot model. Default success paths.
// Override per-test for conflict/unavailable scenarios.
vi.mock('@repo/data/reservations', () => ({
  reserveWithConflictGuard: vi.fn().mockResolvedValue({
    outcome: 'created',
    reservationId: 'r1',
  }),
  moveReservationWithConflictGuard: vi.fn().mockResolvedValue({
    outcome: 'moved',
  }),
  createRentalBookingsWithGuard: vi.fn().mockResolvedValue({
    outcome: 'created',
    bookingIds: ['rb1'],
  }),
}))

import {
  reserveItem,
  unreserveItem,
  checkInReservation,
  resumeWalkIn,
  undoDepartWalkIn,
  markDeparted,
  markNoShow,
  updateReservationNotes,
  moveReservation,
  moveReservationToSeats,
  blockBed,
  unblockBed,
  holdBed,
  compBed,
  uncompBed,
  cancelReservation,
  refundReservation,
  releaseHold,
  convertHoldToWalkIn,
  markRentalPickedUp,
  markRentalReturned,
  createWalkInRental,
  createPoolSeat,
  deletePoolSeat,
  addSeatToGroup,
  removeGroupSeat,
  removeFailedReservation,
  collectReservationPayment,
  getStripeConnectionToken,
  getCollectStatus,
  cancelCollection,
  splitWalkInSeat,
  collectRentalPayment,
  getRentalCollectStatus,
  cancelRentalCollection,
  refundRentalBooking,
  getRentalRefundQuote,
  findReservations,
  reserveItems,
  holdBeds,
  blockBeds,
  compBeds,
  settleReservation,
  closeDay,
  getDayShiftItems,
  getOpenTillItems,
  getManageTrends,
  getManageTrendsCsv,
  getTillStatus,
  closeTill,
} from './actions'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { ensureTerminalLocation, createConnectionToken } from '@repo/data/stripe'
import { issueReservationRefund } from '@repo/data/refund'
import {
  getRevenueByChannelByDay,
  getOccupancyByDay,
  getReservationDayStats,
  toFiguresCsv,
} from '@repo/data/analytics'
import {
  createReservationMolliePayment,
  reverifyAndFinalizeReservation,
  cancelReservationMolliePayment,
} from '@repo/data/reservation-payment'
import {
  startRentalCollect,
  reverifyCollectingRentalGroup,
  abandonRentalCollect,
} from '@repo/data/collect'
import {
  reserveWithConflictGuard,
  moveReservationWithConflictGuard,
  createRentalBookingsWithGuard,
} from '@repo/data/reservations'
import { recordSettlement, voidSettlementsForReservation, closeAllOpenTills, getEmployeeShiftItems, getOpenTillItemsByEmployee, getOpenTill, closeEmployeeTill } from '@repo/data/till'
import { processConfirmedReservation, processCashRentalBooking } from '@repo/data/payment'
import { refundPaymentFull } from '@/lib/refund-payment'
import { rollbackCollectWalkIn } from '@repo/data/collect-sweep'
// Aliased to __mocks__ — the DB interpreter of the state machine (track 018 P4).
import { applyTransition } from '@repo/data/reservation-machine-apply'
import dayjs from 'dayjs'
import { getActiveReservation } from '@repo/floor-core/bed-state'

const mockAuth = vi.mocked(auth)
const mockApply = vi.mocked(applyTransition)
const mockProcessConfirmedReservation = vi.mocked(processConfirmedReservation)
const mockProcessCashRentalBooking = vi.mocked(processCashRentalBooking)
const mockGuard = vi.mocked(reserveWithConflictGuard)
const mockMoveGuard = vi.mocked(moveReservationWithConflictGuard)
const mockRentalGuard = vi.mocked(createRentalBookingsWithGuard)

const OWNER_ID = 'owner-1'
const OTHER_ID = 'other-1'
const SITE_ID = 'site-1'
const ITEM_ID = 'item-1'
const RES_ID = 'res-1'

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
  // Guard defaults: success paths. Override in conflict/unavailable tests.
  mockGuard.mockResolvedValue({ outcome: 'created', reservationId: 'r1' })
  mockMoveGuard.mockResolvedValue({ outcome: 'moved' })
  mockRentalGuard.mockResolvedValue({ outcome: 'created', bookingIds: ['rb1'] })
  // Machine default: every transition applies. Reject-path tests override per-call.
  mockApply.mockResolvedValue({
    outcome: 'applied',
    transition: {} as any,
    state: { kind: 'walkin', pay: 'settled', occ: 'present', released: false },
    newReservationId: 'new-res-id',
  } as any)
})

function authenticateAsOwner() {
  mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
  vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
}

function authenticateAsNonOwner() {
  mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
  vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
}

// ─── Authorization ─────────────────────────────────────────────────────────

describe('manage actions authorization', () => {
  it('rejects unauthenticated user for reserveItem', async () => {
    const res = await reserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })

  it('rejects non-owner for reserveItem', async () => {
    authenticateAsNonOwner()
    const res = await reserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })

  it('rejects unauthenticated for checkInReservation', async () => {
    const res = await checkInReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })

  it('rejects non-owner for markDeparted', async () => {
    authenticateAsNonOwner()
    const res = await markDeparted(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })

  it('rejects non-owner for blockBed', async () => {
    authenticateAsNonOwner()
    const res = await blockBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })

  it('rejects non-owner for createWalkInRental', async () => {
    authenticateAsNonOwner()
    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
    })
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
  })
})

// ─── reserveItem (walk-in) ──────────────────────────────────────────────────

describe('reserveItem', () => {
  it('creates walk-in reservation with paid-in-cash status', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null) // no pair

    const res = await reserveItem(SITE_ID, ITEM_ID, 'John', 'VIP guest')
    expect(res.status).toBe('ok')

    // Guard is called — check the data it received
    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.status).toBe('paid-in-cash')
    expect(guardCall.operationalStatus).toBe('walked-in')
    expect(guardCall.guestName).toBe('John')
    expect(guardCall.internalNotes).toBe('VIP guest')
    expect(guardCall.itemIds).toEqual([ITEM_ID])
    expect(guardCall.siteId).toBe(SITE_ID)
    // prisma.reservation.create must NOT be called directly (guard owns create)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('includes paired item automatically via SunbedGroup', async () => {
    authenticateAsOwner()
    // getGroupMemberIds: findUnique returns an item with a sunbedGroupId
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: 'pair-1',
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    // findMany for siblings
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    await reserveItem(SITE_ID, ITEM_ID)

    // Guard must receive the fully expanded id list (primary + sibling)
    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID, 'pair-1'])
  })

  // Track 021 P1: grouping is the ONLY pairing representation (see the calendar
  // twin). A legacy pairId with no SunbedGroup must not silently expand a
  // floor-staff reservation to a second bed.
  it('does NOT expand a legacy pairId when the item has no SunbedGroup', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: 'pair-1',
      sunbedGroupId: null,
      pairedBy: null,
    } as any)

    await reserveItem(SITE_ID, ITEM_ID)

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID])
  })

  it('truncates guest name to 200 chars and notes to 500', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await reserveItem(SITE_ID, ITEM_ID, 'A'.repeat(300), 'B'.repeat(600))

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.guestName).toHaveLength(200)
    expect(guardCall.internalNotes).toHaveLength(500)
  })

  it('defaults to a single-day (today) reservation when no end date given', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await reserveItem(SITE_ID, ITEM_ID)

    // With no tz fields in the mock, the fallback is 'Europe/Madrid'.
    // Compare against siteDayBounds to prove venue-local anchoring (not server-tz dayjs).
    const { start: expectedFrom, end: expectedTo } = siteDayBounds({})
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('extends the reservation to the end of the given `until` date', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')
    const res = await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)
    expect(res.status).toBe('ok')

    const { start: expectedFrom } = siteDayBounds({})
    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('passes the expanded id list (primary + siblings) to the guard for conflict checking', async () => {
    // This is the fix for the pair-expansion double-booking bug: siblings must
    // be expanded BEFORE the guard call, so the guard's conflict check covers them.
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID, pairId: 'pair-1', sunbedGroupId: 'group-1', pairedBy: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    const until = dayjs().add(2, 'day').format('YYYY-MM-DD')
    await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)

    const { start: expectedFrom } = siteDayBounds({})
    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const guardCall = mockGuard.mock.calls[0][0]
    // Both the primary item AND the sibling must reach the guard
    expect(guardCall.itemIds).toContain(ITEM_ID)
    expect(guardCall.itemIds).toContain('pair-1')
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
  })

  it('rejects when the guard returns a conflict', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const until = dayjs().add(4, 'day').format('YYYY-MM-DD')
    const res = await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('rejects an invalid end date', async () => {
    authenticateAsOwner()
    const res = await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('rejects an end date in the past', async () => {
    authenticateAsOwner()
    const until = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('rejects a range longer than 90 days', async () => {
    authenticateAsOwner()
    const until = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })
})

// ─── Venue-local timezone correctness for create actions ───────────────────
//
// These tests prove that on-site create actions anchor from/to to the venue's
// civil day, not the server timezone. The bug: a server in UTC creates a walk-in
// whose `to` lands at midnight UTC (= 02:00 venue time next day), so the
// occupancy query (venue-local) sees it as occupying tomorrow's window too.
//
// Strategy: mock the site with a timezone several hours ahead of the test runner
// (which is typically UTC in CI). For 'Pacific/Kiritimati' (UTC+14) the venue
// end-of-day is 10:00 UTC of the same wall-clock day. A server-tz `endOf('day')`
// in UTC = 23:59:59 UTC — far later than 10:00 UTC — so the two approaches
// produce measurably different timestamps.

describe('venue-local timezone anchoring for create actions', () => {
  // A timezone far ahead of UTC so the divergence is maximally visible in tests.
  // UTC+14 means civil-day ends at 10:00:00 UTC (23:59:59 Kiritimati − 14h).
  const KIRITIMATI_TZ = 'Pacific/Kiritimati'
  const HAWAII_TZ = 'Pacific/Honolulu' // UTC-10

  // Mock site with explicit timezone; no lat/lng needed (timeZone takes priority).
  function siteWithTz(timeZone: string) {
    return { userId: OWNER_ID, type: 'free', price: null, timeZone, locationLat: null, locationLng: null }
  }

  it('reserveItem: `from` and `to` match venue-local siteDayBounds, not server-tz dayjs', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue(siteWithTz(KIRITIMATI_TZ) as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])

    await reserveItem(SITE_ID, ITEM_ID)

    const { start: expectedFrom, end: expectedTo } = siteDayBounds({ timeZone: KIRITIMATI_TZ })
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())

    // Prove the fix matters: server-tz end-of-day diverges from venue end-of-day.
    // In UTC CI, dayjs().endOf('day') = 23:59:59 UTC; Kiritimati end = ~10:00 UTC.
    const serverTzEnd = dayjs().endOf('day').toDate()
    // They should differ (unless tests run in Kiritimati tz, which is never the case).
    expect(expectedTo.getTime()).not.toBe(serverTzEnd.getTime())
  })

  it('reserveItem `until` extension: `to` is venue-local end of the picked day', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue(siteWithTz(HAWAII_TZ) as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])

    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')
    await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, until)

    // Expected: end of `until` day in Hawaii time (UTC-10 → adds 10h to midnight)
    const expectedTo = siteDayBounds({ timeZone: HAWAII_TZ }, new Date(until + 'T12:00:00.000Z')).end
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())

    // Prove it differs from a naive server-tz calculation
    const naiveTo = dayjs(until).endOf('day').toDate()
    expect(expectedTo.getTime()).not.toBe(naiveTo.getTime())
  })

  it('holdBed: `from`/`to` use venue-local day bounds', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue(siteWithTz(KIRITIMATI_TZ) as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)

    await holdBed(SITE_ID, ITEM_ID)

    const { start: expectedFrom, end: expectedTo } = siteDayBounds({ timeZone: KIRITIMATI_TZ })
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('compBed: `from`/`to` use venue-local day bounds', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue(siteWithTz(KIRITIMATI_TZ) as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)

    await compBed(SITE_ID, ITEM_ID)

    const { start: expectedFrom, end: expectedTo } = siteDayBounds({ timeZone: KIRITIMATI_TZ })
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('createWalkInRental all-day: `to` is venue-local end-of-day, not server-tz', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue(siteWithTz(KIRITIMATI_TZ) as any)
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', siteId: SITE_ID, name: 'Board', active: true, pricePerDay: 20, pricePerHour: null },
    ] as any)
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    mockRentalGuard.mockResolvedValueOnce({ outcome: 'created', bookingIds: ['rb1'] })

    await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
    })

    const rentalCall = mockRentalGuard.mock.calls[0][0]
    const storedTo = rentalCall[0].to as Date
    const { end: expectedTo } = siteDayBounds({ timeZone: KIRITIMATI_TZ })
    expect(storedTo.getTime()).toBe(expectedTo.getTime())

    // Verify it diverges from server-tz end-of-day
    const serverTzEnd = dayjs().endOf('day').toDate()
    expect(storedTo.getTime()).not.toBe(serverTzEnd.getTime())
  })

})

// ─── unreserveItem ─────────────────────────────────────────────────────────

describe('unreserveItem (machine-delegating)', () => {
  const lookupWalkIn = (items: { id: string }[] = [{ id: ITEM_ID }]) =>
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({ id: RES_ID, items } as any)

  it('whole mode: locates the cash walk-in (overlap-today, ANY op status) and applies staff.unreserve.whole', async () => {
    authenticateAsOwner()
    lookupWalkIn()

    const res = await unreserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    // Lookup filter is still action-owned: overlap semantics + kind filter.
    const where = vi.mocked(prisma.reservation.findFirst).mock.calls[0][0]?.where as any
    expect(where.from).toHaveProperty('lte')
    expect(where.to).toHaveProperty('gte')
    expect(where.status).toBe('paid-in-cash')
    // Unreservable in ANY operational state (incl. departed / no-show — track 012).
    expect(where.operationalStatus).toBeUndefined()
    expect(where.items.some.id).toBe(ITEM_ID)

    // Refund-vs-delete is STATE-DERIVED inside the machine (settled ⇒ kept as
    // refunded + till void + credit note; unsettled ⇒ delete) — the action only
    // names the event. See @repo/data reservation-machine(-apply) tests + matrix.
    // Refund attribution (Option B): the current worker chip rides along —
    // counter-entries for already-closed cash debit the REFUNDER's drawer.
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.unreserve.whole', { employeeId: null })
  })

  it('seat mode on a multi-seat party applies staff.unreserve.seat for the tapped seat', async () => {
    authenticateAsOwner()
    lookupWalkIn([{ id: ITEM_ID }, { id: 'item-b' }])

    const res = await unreserveItem(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.unreserve.seat', { itemIds: [ITEM_ID], employeeId: null })
  })

  it('seat mode on a single-seat reservation falls back to whole release', async () => {
    authenticateAsOwner()
    lookupWalkIn([{ id: ITEM_ID }])

    const res = await unreserveItem(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.unreserve.whole', { employeeId: null })
  })

  it('returns error (and no revalidate, no machine call) when no walk-in matches', async () => {
    const { revalidatePath } = await import('next/cache')
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue(null)

    const res = await unreserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no walk-in reservation found/i)
    expect(mockApply).not.toHaveBeenCalled()
    expect(vi.mocked(revalidatePath)).not.toHaveBeenCalled()
  })

  it('maps a machine rejection to the standard error shape', async () => {
    authenticateAsOwner()
    lookupWalkIn()
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'walkin', pay: 'collecting', occ: 'present', released: false },
      event: 'staff.unreserve.whole',
      reason: 'no matching transition (must-reject cell)',
    } as any)

    const res = await unreserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
  })

  it('rejects unauthenticated caller without touching the machine', async () => {
    const res = await unreserveItem(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(mockApply).not.toHaveBeenCalled()
  })
})
// ─── checkInReservation ─────────────────────────────────────────────────────

// Shared site stub with tz/coord fields for the three lifecycle actions.
const SITE_TZ_STUB = { timeZone: 'Europe/Madrid', locationLat: '40.416', locationLng: '-3.703' }

describe('checkInReservation (machine-delegating)', () => {
  it('delegates to staff.checkIn — guards + day-row semantics live in the machine', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)

    const res = await checkInReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.checkIn')
  })

  it('maps a machine rejection to "Cannot check in from status: kind·pay·occ"', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    // D10 example: a hold has no staff.checkIn row in the table.
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'hold', pay: 'none', occ: 'expected', released: false },
      event: 'staff.checkIn',
      reason: 'no matching transition (must-reject cell)',
    } as any)

    const res = await checkInReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Cannot check in from status')
    expect(res.errors?.[0]).toContain('hold·none·expected')
  })

  it('rejects reservation belonging to different site without invoking the machine', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: 'other-site' } as any)

    const res = await checkInReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Reservation not found')
    expect(mockApply).not.toHaveBeenCalled()
  })
})

// ─── markDeparted ───────────────────────────────────────────────────────────

describe('markDeparted (whole, machine-delegating)', () => {
  it('delegates to staff.depart — multiday-vs-lastday branching is a machine fact', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      items: [{ id: ITEM_ID }],
    } as any)

    const res = await markDeparted(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.depart')
  })

  it('maps a machine rejection to a Cannot-mark-departed error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'online', pay: 'complete', occ: 'expected', released: false },
      event: 'staff.depart',
      reason: 'no matching transition (must-reject cell)',
    } as any)

    const res = await markDeparted(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Cannot mark departed')
  })
})
// ─── markDeparted — split-then-depart (cash walk-in per-seat) ───────────────

describe('markDeparted split-then-depart (machine split.subset)', () => {
  // Seat/amount/till partitioning, lineage stamping, and depart branching are
  // machine effects — tested in @repo/data (interpreter) and the matrix. Here we
  // pin the ACTION contract: which events it names, with which subsets, in
  // which order, and the fall-through rules.
  const THREE = [{ id: ITEM_ID }, { id: 'item-b' }, { id: 'item-c' }]
  const lookup = (items: { id: string }[]) => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID, items } as any)
  }
  const applied = (extra: Record<string, unknown> = {}) =>
    (({
      outcome: 'applied',
      transition: {} as any,
      state: {} as any,
      ...extra
    }) as any)

  it('strict subset → split.subset with the subset ids, then staff.depart on the NEW reservation', async () => {
    lookup(THREE)
    mockApply
      .mockResolvedValueOnce(applied({ newReservationId: 'new-res-split' }))
      .mockResolvedValueOnce(applied())

    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenNthCalledWith(1, RES_ID, 'split.subset', { itemIds: [ITEM_ID] })
    expect(mockApply).toHaveBeenNthCalledWith(2, 'new-res-split', 'staff.depart')
  })

  it('2-of-3 subset departs together: both ids in ONE split.subset call', async () => {
    lookup(THREE)
    mockApply
      .mockResolvedValueOnce(applied({ newReservationId: 'new-res-split' }))
      .mockResolvedValueOnce(applied())

    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID, 'item-b'])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenNthCalledWith(1, RES_ID, 'split.subset', {
      itemIds: [ITEM_ID, 'item-b'],
    })
  })

  it('ids not on the reservation are filtered — unknown-only selection is a whole depart', async () => {
    lookup(THREE)
    const res = await markDeparted(SITE_ID, RES_ID, undefined, ['not-a-member'])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledExactlyOnceWith(RES_ID, 'staff.depart')
  })

  it('splitItemIds covering ALL items → whole depart (no pointless split)', async () => {
    lookup(THREE)
    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID, 'item-b', 'item-c'])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledExactlyOnceWith(RES_ID, 'staff.depart')
  })

  it('single-item reservation with splitItemIds → whole depart', async () => {
    lookup([{ id: ITEM_ID }])
    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledExactlyOnceWith(RES_ID, 'staff.depart')
  })

  it('machine split REJECTION (online complete / QR-collected kinds) falls through to whole depart', async () => {
    lookup(THREE)
    mockApply
      .mockResolvedValueOnce({
        outcome: 'rejected',
        state: { kind: 'online', pay: 'complete', occ: 'present', released: false },
        event: 'split.subset',
        reason: 'no matching transition (must-reject cell)',
      } as any)
      .mockResolvedValueOnce(applied())

    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID])
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenNthCalledWith(2, RES_ID, 'staff.depart')
  })

  it('split applied but depart of the peeled reservation fails → error surfaced', async () => {
    lookup(THREE)
    mockApply
      .mockResolvedValueOnce(applied({ newReservationId: 'new-res-split' }))
      .mockResolvedValueOnce({
        outcome: 'rejected',
        state: { kind: 'walkin', pay: 'settled', occ: 'expected', released: false },
        event: 'staff.depart',
        reason: 'no matching transition (must-reject cell)',
      } as any)

    const res = await markDeparted(SITE_ID, RES_ID, undefined, [ITEM_ID])
    expect(res.status).toBe('error')
  })
})
// ─── markNoShow ─────────────────────────────────────────────────────────────

describe('markNoShow (machine-delegating)', () => {
  it('delegates to staff.noShow — kind guard (holds rejected) is machine-owned', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    const res = await markNoShow(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.noShow')
  })

  it('maps a machine rejection to a Cannot-mark-no-show error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'online', pay: 'complete', occ: 'present', released: false },
      event: 'staff.noShow',
      reason: 'no matching transition (must-reject cell)',
    } as any)
    const res = await markNoShow(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Cannot mark no-show')
  })
})

// ─── Per-day lifecycle — multiday booking behavior ─────────────────────────
//
// These tests verify the three P1 bugs are fixed:
//   (a) A booking checked in on day-1 shows TODAY's row as `expected` on day-2.
//   (b) Departing on day-1 leaves the bed RESERVED for day-2 (double-sell fix).
//   (c) Per-day checkedInAt is today's, not the stale day-1 value.

describe('multiday per-day lifecycle', () => {
  it('(a+c) day-2 semantics live in the machine: check-in only names staff.checkIn', async () => {
    // The day-2 rules formerly asserted here — "today-row wins over the stale
    // day-1 parent" and "checkedInAt is stamped with TODAY's time, mirrored to
    // the legacy field" — are machine facts now: deriveState today-row
    // precedence (reservation-machine.test.ts) and the atomic dayRow executor
    // (reservation-machine-apply.integration.test.ts + the matrix checkIn
    // cell). The action's whole remaining contract is delegation.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)

    const res = await checkInReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.checkIn')
  })

  it('(b) day-1 departure leaves bed reserved for day-2 (getActiveReservation still returns it)', () => {
    // Simulate: parent says departed (day-1 action), but today (day-2) row says expected.
    // bed-state.ts effectiveOpStatus must read today's row, NOT the parent.
    const item = {
      id: ITEM_ID,
      number: 10101,
      group: 1,
      status: 'active',
      reservations: [
        {
          id: RES_ID,
          siteId: SITE_ID,
          type: 'days',
          status: 'complete',
          operationalStatus: 'departed', // parent: day-1 departure
          from: dayjs().subtract(1, 'day').toDate(),
          to: dayjs().add(2, 'day').toDate(), // still ongoing
          user: { id: 'u1', email: 'g@test.com' },
          today: {
            id: 'rd-2',
            reservationId: RES_ID,
            date: new Date(),
            operationalStatus: 'expected', // day-2 row: expected (re-cycled)
            checkedInAt: null,
            departedAt: null,
          },
        },
      ],
    } as any

    // With today row: bed should still be ACTIVE (not filter it out) because today = expected
    const activeRes = getActiveReservation(item)
    expect(activeRes).not.toBeNull()
    expect(activeRes?.today?.operationalStatus).toBe('expected')
  })
})
// ─── updateReservationNotes ─────────────────────────────────────────────────

describe('updateReservationNotes', () => {
  it('updates notes and truncates to 500 chars', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)

    const longNotes = 'X'.repeat(600)
    const res = await updateReservationNotes(SITE_ID, RES_ID, longNotes)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.update).mock.calls[0][0].data.internalNotes).toHaveLength(500)
  })
})

// ─── moveReservation ────────────────────────────────────────────────────────

describe('moveReservation', () => {
  it('calls move guard with expanded item list and returns ok', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'checked-in',
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'new-item-1' },
      { id: 'new-item-2' },
    ] as any)
    // getGroupMemberIds: no siblings for either new item
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    const res = await moveReservation(SITE_ID, RES_ID, ['new-item-1', 'new-item-2'])
    expect(res.status).toBe('ok')

    // Guard must be called with the reservation id and the (un-expanded) item list
    expect(mockMoveGuard).toHaveBeenCalledWith(RES_ID, ['new-item-1', 'new-item-2'])
    // prisma.reservation.update must NOT be called directly — guard owns the write
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('expands SunbedGroup siblings of newItemIds before calling the guard', async () => {
    // Ensures the conflict check sees the full pair, not just the requested item.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'checked-in',
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'new-item-1' },
    ] as any)
    // getGroupMemberIds for 'new-item-1' → SunbedGroup sibling 'sibling-1'
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      pairId: null,
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    // findMany for group members
    vi.mocked(prisma.inventoryItem.findMany)
      .mockResolvedValueOnce([{ id: 'new-item-1' }] as any) // validation findMany
      .mockResolvedValueOnce([{ id: 'sibling-1' }] as any) // group siblings findMany

    const res = await moveReservation(SITE_ID, RES_ID, ['new-item-1'])
    expect(res.status).toBe('ok')

    // Guard must receive the expanded list including the sibling
    const guardArgs = mockMoveGuard.mock.calls[0]
    expect(guardArgs[0]).toBe(RES_ID)
    expect(guardArgs[1]).toContain('new-item-1')
    expect(guardArgs[1]).toContain('sibling-1')
  })

  it('rejects move when guard returns conflict (target bed already occupied)', async () => {
    // This is the bug that moveReservationWithConflictGuard fixes: the old code
    // used a bare prisma.reservation.update with no conflict check, allowing the
    // move to double-book a bed already reserved by another reservation.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'checked-in',
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: 'new-item-1' },
    ] as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    mockMoveGuard.mockResolvedValueOnce({
      outcome: 'conflict',
      conflictingReservationId: 'other-res',
    })

    const res = await moveReservation(SITE_ID, RES_ID, ['new-item-1'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved/i)
    // Guard ran; prisma.reservation.update must NOT have been called
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('rejects move for departed reservation', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'departed',
    } as any)

    const res = await moveReservation(SITE_ID, RES_ID, ['new-1'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Cannot move')
  })

  it('rejects move for no-show reservation', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'no-show',
    } as any)

    const res = await moveReservation(SITE_ID, RES_ID, ['new-1'])
    expect(res.status).toBe('error')
  })

  it('rejects when new items not found or inactive', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'checked-in',
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'new-1' }] as any) // only 1 of 2

    const res = await moveReservation(SITE_ID, RES_ID, ['new-1', 'new-2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('not found or inactive')
  })
})

// ─── Rental Operations ──────────────────────────────────────────────────────

describe('markRentalPickedUp', () => {
  it('transitions reserved -> picked-up', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'reserved',
    } as any)
    vi.mocked(prisma.rentalBooking.update).mockResolvedValue({} as any)

    const res = await markRentalPickedUp(SITE_ID, 'booking-1')
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.rentalBooking.update).mock.calls[0][0].data.operationalStatus).toBe('picked-up')
  })

  it('rejects pickup from non-reserved status', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'picked-up',
    } as any)

    const res = await markRentalPickedUp(SITE_ID, 'booking-1')
    expect(res.status).toBe('error')
  })
})

describe('markRentalReturned', () => {
  it('transitions picked-up -> returned', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'picked-up',
    } as any)
    vi.mocked(prisma.rentalBooking.update).mockResolvedValue({} as any)

    const res = await markRentalReturned(SITE_ID, 'booking-1')
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.rentalBooking.update).mock.calls[0][0].data.operationalStatus).toBe('returned')
  })

  it('rejects return from reserved status', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      operationalStatus: 'reserved',
    } as any)

    const res = await markRentalReturned(SITE_ID, 'booking-1')
    expect(res.status).toBe('error')
  })
})

// ─── createWalkInRental ─────────────────────────────────────────────────────

describe('createWalkInRental', () => {
  it('calls the rental guard with correct daily pricing data and returns ok', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Surfboard', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 15, pricePerHour: null },
    ] as any)
    // Guard default: created (success). No aggregate/create calls expected.

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 2 }],
      durationType: 'days',
      paymentType: 'cash',
    })

    expect(res.status).toBe('ok')
    expect(res.bookingIds).toEqual(['rb1']) // from guard mock

    // Guard must be called with correctly-priced booking data
    const [guardInputs] = mockRentalGuard.mock.calls[0]
    expect(guardInputs).toHaveLength(1)
    expect(guardInputs[0].rentalItemId).toBe('ri-1')
    expect(guardInputs[0].status).toBe('paid-in-cash')
    expect(guardInputs[0].operationalStatus).toBe('picked-up')
    expect(guardInputs[0].quantity).toBe(2)

    // prisma.rentalBooking.create must NOT be called directly — guard owns creation
    expect(vi.mocked(prisma.rentalBooking.create)).not.toHaveBeenCalled()
  })

  it('sets zero totalPrice and paymentAmount for free walk-in rental', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Kayak', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 15, pricePerHour: null },
    ] as any)

    await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'free',
    })

    const [guardInputs] = mockRentalGuard.mock.calls[0]
    expect(guardInputs[0].totalPrice).toBe(0)
    expect(guardInputs[0].paymentAmount).toBe(0)
  })

  it('rejects when rental item not found or inactive (pre-guard check)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([]) // none found

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-missing', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
    })

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('not available')
    // Guard must NOT be called — rejected before reaching it
    expect(mockRentalGuard).not.toHaveBeenCalled()
  })

  it('rejects when guard returns unavailable (quantity race closed)', async () => {
    // This is the bug createRentalBookingsWithGuard fixes: the old code checked
    // availability then created in a loop — two concurrent requests could both
    // pass the check and both create, exceeding totalQuantity. The guard
    // collapses check + create into one transaction so the second request sees
    // the first one's bookings before writing.
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Paddle Board', siteId: SITE_ID, active: true, totalQuantity: 3, pricePerDay: 10, pricePerHour: null },
    ] as any)
    mockRentalGuard.mockResolvedValueOnce({ outcome: 'unavailable', rentalItemId: 'ri-1' })

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 2 }],
      durationType: 'days',
      paymentType: 'cash',
    })

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('available')
    expect(res.errors?.[0]).toContain('Paddle Board')
    // prisma.rentalBooking.create must NOT have been called
    expect(vi.mocked(prisma.rentalBooking.create)).not.toHaveBeenCalled()
  })

  it('passes correct paymentAmount (= totalPrice) to guard for cash walk-in', async () => {
    // paymentAmount === totalPrice for walk-in cash rentals — the operator
    // collects the full price in cash, so the amounts must match for reconciliation
    // and downstream invoicing to work correctly.
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Snorkel', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 20, pricePerHour: null },
    ] as any)

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 3 }],
      durationType: 'days',
      paymentType: 'cash',
    })

    expect(res.status).toBe('ok')

    const [guardInputs] = mockRentalGuard.mock.calls[0]
    // totalPrice: 20 (pricePerDay) * 1 (day) * 3 (quantity) = 60
    expect(guardInputs[0].totalPrice).toBe(60)
    expect(guardInputs[0].paymentAmount).toBe(60)
  })

  it('records a TillEntry per booking when recordCashSettlement=true (genuine cash)', async () => {
    // Genuine cash: recordCashSettlement=true, paymentType='cash' → recordSettlement
    // called for each created booking with the booking's paymentAmount (not a literal).
    // Guard returns two booking ids → two settlements recorded.
    authenticateAsOwner()
    mockRentalGuard.mockResolvedValueOnce({ outcome: 'created', bookingIds: ['rb-a', 'rb-b'] })
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Surfboard', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 30, pricePerHour: null },
      { id: 'ri-2', name: 'Kayak', siteId: SITE_ID, active: true, totalQuantity: 5, pricePerDay: 25, pricePerHour: null },
    ] as any)

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [
        { rentalItemId: 'ri-1', quantity: 1 }, // 30 * 1 * 1 = 30
        { rentalItemId: 'ri-2', quantity: 2 }, // 25 * 1 * 2 = 50
      ],
      durationType: 'days',
      paymentType: 'cash',
      recordCashSettlement: true,
    })

    expect(res.status).toBe('ok')

    const mockRecord = vi.mocked(recordSettlement)
    expect(mockRecord).toHaveBeenCalledTimes(2)
    // First booking (rb-a) → 30; second booking (rb-b) → 50
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ siteId: SITE_ID, rentalBookingId: 'rb-a', amount: 30 }),
    )
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ siteId: SITE_ID, rentalBookingId: 'rb-b', amount: 50 }),
    )
  })

  it('does NOT record a TillEntry when recordCashSettlement is omitted (Card / QR path)', async () => {
    // The Card(QR) path creates bookings as cash so paymentAmount is persisted,
    // then calls collectRentalPayment (Mollie) separately. If a TillEntry were
    // recorded here it would double-count the transaction.
    // CreateRentalModal passes recordCashSettlement: false (via wirePaymentType='cash')
    // when paymentType === 'card'; omitting the flag must also skip settlement.
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Paddleboard', siteId: SITE_ID, active: true, totalQuantity: 5, pricePerDay: 20, pricePerHour: null },
    ] as any)

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
      // recordCashSettlement omitted — default false (Card path omits it)
    })

    expect(res.status).toBe('ok')
    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('does NOT record a TillEntry for a free walk-in rental', async () => {
    // Free bookings have paymentAmount 0 — nothing to put in the drawer.
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Kayak', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 15, pricePerHour: null },
    ] as any)

    await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'free',
      recordCashSettlement: true, // would be no-op even if passed for free
    })

    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('calls processCashRentalBooking for each booking when recordCashSettlement=true', async () => {
    // Genuine cash rental: a PARTNER-only receipt must be issued per booking
    // so the sale has an audit trail. processCashRentalBooking is idempotent.
    authenticateAsOwner()
    mockRentalGuard.mockResolvedValueOnce({ outcome: 'created', bookingIds: ['rb-x', 'rb-y'] })
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Surfboard', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 30, pricePerHour: null },
      { id: 'ri-2', name: 'Kayak', siteId: SITE_ID, active: true, totalQuantity: 5, pricePerDay: 25, pricePerHour: null },
    ] as any)

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [
        { rentalItemId: 'ri-1', quantity: 1 },
        { rentalItemId: 'ri-2', quantity: 1 },
      ],
      durationType: 'days',
      paymentType: 'cash',
      recordCashSettlement: true,
    })

    expect(res.status).toBe('ok')
    expect(mockProcessCashRentalBooking).toHaveBeenCalledTimes(2)
    expect(mockProcessCashRentalBooking).toHaveBeenCalledWith('rb-x')
    expect(mockProcessCashRentalBooking).toHaveBeenCalledWith('rb-y')
  })

  it('does NOT call processCashRentalBooking when recordCashSettlement is omitted (Card/QR path)', async () => {
    // Card(QR) path: createWalkInRental is called with paymentType='cash' but
    // recordCashSettlement=false; the booking is later collected via Mollie which
    // creates a PARTNER+PLATFORM invoice. Issuing a cash receipt here would
    // produce a duplicate invoice for the booking.
    authenticateAsOwner()
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Paddleboard', siteId: SITE_ID, active: true, totalQuantity: 5, pricePerDay: 20, pricePerHour: null },
    ] as any)

    await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
      // recordCashSettlement omitted — Card(QR) path
    })

    expect(mockProcessCashRentalBooking).not.toHaveBeenCalled()
  })

  it('does NOT fail if processCashRentalBooking throws (non-blocking receipt)', async () => {
    // Receipt failure must not roll back or error the rental creation.
    authenticateAsOwner()
    mockRentalGuard.mockResolvedValueOnce({ outcome: 'created', bookingIds: ['rb-fail'] })
    vi.mocked(prisma.rentalItem.findMany).mockResolvedValue([
      { id: 'ri-1', name: 'Kayak', siteId: SITE_ID, active: true, totalQuantity: 10, pricePerDay: 15, pricePerHour: null },
    ] as any)
    mockProcessCashRentalBooking.mockRejectedValueOnce(new Error('invoice service down'))

    const res = await createWalkInRental({
      siteId: SITE_ID,
      items: [{ rentalItemId: 'ri-1', quantity: 1 }],
      durationType: 'days',
      paymentType: 'cash',
      recordCashSettlement: true,
    })

    expect(res.status).toBe('ok')
  })
})

// ─── applyToPair = false — single-seat mode ─────────────────────────────────

describe('reserveItem with applyToPair = false', () => {
  it('does NOT look up or add the group members when applyToPair is false', async () => {
    authenticateAsOwner()

    const res = await reserveItem(SITE_ID, ITEM_ID, 'Solo guest', undefined, undefined, undefined, false)
    expect(res.status).toBe('ok')

    // getGroupMemberIds calls inventoryItem.findUnique — must NOT be called
    expect(vi.mocked(prisma.inventoryItem.findUnique)).not.toHaveBeenCalled()

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID])
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('still adds group member when applyToPair is true (default behavior preserved)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: 'pair-1',
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true)

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID, 'pair-1'])
  })
})

describe('blockBed with applyToPair = false', () => {
  it('does NOT look up or add group members when applyToPair is false', async () => {
    authenticateAsOwner()

    const res = await blockBed(SITE_ID, ITEM_ID, undefined, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.inventoryItem.findUnique)).not.toHaveBeenCalled()

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID])
    expect(guardCall.operationalStatus).toBe('blocked')
    // blockBed must not call prisma.reservation.create directly
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('still adds group member when applyToPair is true (default behavior preserved)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: 'pair-1',
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    await blockBed(SITE_ID, ITEM_ID, undefined, undefined, true)

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID, 'pair-1'])
  })

  it('rejects blocking an already-occupied bed (guard returns conflict)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await blockBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('blocks stickily — passes a far-future out-of-service end date to the guard', async () => {
    authenticateAsOwner()

    await blockBed(SITE_ID, ITEM_ID, undefined, undefined, false)

    const guardCall = mockGuard.mock.calls[0][0]
    // A block is sticky: `to` is far in the future so it survives the daily
    // rollover (overlaps every day) and the cleanup cron (to is never < now)
    // until the operator taps Unblock.
    expect((guardCall.to as Date).getUTCFullYear()).toBe(2999)
  })
})

// NOTE (track 018 P4): the former "unreserveItem with applyToPair = false" and
// "unreserveItem void settlements" suites asserted the pre-machine delete/void
// internals. Refund-vs-delete and till partitioning are now state-derived
// machine effects — covered by @repo/data reservation-machine(-apply) tests and
// the state-machine matrix; the action contract lives in
// "unreserveItem (machine-delegating)" above.

// ─── Pool Seat Actions ──────────────────────────────────────────────────────

describe('createPoolSeat', () => {
  it('creates first pool seat for parcel with number parcel*10000+9901', async () => {
    authenticateAsOwner()
    // No existing pool seats in the band
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)

    const res = await createPoolSeat(SITE_ID, 1)
    expect(res.status).toBe('ok')

    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.number).toBe(19901) // parcel 1: 1*10000 + 9900 + 1
    expect(createCall.data.status).toBe('pool')
    expect(createCall.data.group).toBe(1)
    expect(createCall.data.locationLat).toBe('0')
    expect(createCall.data.locationLng).toBe('0')
    expect(createCall.data.siteId).toBe(SITE_ID)
  })

  it('computes next seq from max existing pool number', async () => {
    authenticateAsOwner()
    // Two existing seats: 19901 and 19902 (seq 1 and 2)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { number: 19902 }, // highest first (orderBy: number desc)
      { number: 19901 },
    ] as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)

    const res = await createPoolSeat(SITE_ID, 1)
    expect(res.status).toBe('ok')

    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.number).toBe(19903) // seq 3
  })

  it('uses parcel-scoped band — parcel 2 starts at 29901', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({} as any)

    const res = await createPoolSeat(SITE_ID, 2)
    expect(res.status).toBe('ok')

    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.number).toBe(29901) // parcel 2: 2*10000 + 9900 + 1
    expect(createCall.data.group).toBe(2)
  })

  it('rejects invalid parcel number', async () => {
    authenticateAsOwner()
    const res = await createPoolSeat(SITE_ID, 0)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await createPoolSeat(SITE_ID, 1)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await createPoolSeat(SITE_ID, 1)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })
})

describe('deletePoolSeat', () => {
  it('deletes a free pool seat successfully', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'pool',
      number: 19901,
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue(null) // no active reservation
    vi.mocked(prisma.inventoryItem.delete).mockResolvedValue({} as any)

    const res = await deletePoolSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.inventoryItem.delete)).toHaveBeenCalledWith({ where: { id: ITEM_ID } })
  })

  it('rejects when pool seat has an active reservation (occupied)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'pool',
      number: 19901,
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({ id: RES_ID } as any) // occupied

    const res = await deletePoolSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/release the seat/i)
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects deletion of a non-pool item (regular sunbed)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'active', // not a pool seat
      number: 10101,
    } as any)

    const res = await deletePoolSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not a pool seat/i)
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects when item not found or belongs to different site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: 'other-site',
      status: 'pool',
      number: 19901,
    } as any)

    const res = await deletePoolSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Item not found')
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await deletePoolSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
  })
})

describe('unblockBed with applyToPair = false', () => {
  it('disconnects this item from a 2-item block reservation (partner stays blocked)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({
      id: RES_ID,
      items: [{ id: ITEM_ID }, { id: 'pair-1' }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)

    const res = await unblockBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalledWith({
      where: { id: RES_ID },
      data: { items: { disconnect: [{ id: ITEM_ID }] } },
    })
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('deletes the whole block reservation when it has only 1 item', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({
      id: RES_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await unblockBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalledWith({
      where: { id: RES_ID, siteId: SITE_ID },
    })
  })

  it('returns ok and does nothing when no block reservation found (single mode)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue(null)

    const res = await unblockBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('pair mode (true) still uses deleteMany to free both seats', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await unblockBed(SITE_ID, ITEM_ID, undefined, true)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })
})

// ─── addSeatToGroup ──────────────────────────────────────────────────────────

describe('addSeatToGroup', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })

  it('rejects when item not found or belongs to a different site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Item not found')
  })

  it('rejects when anchor is a FREE pool seat (no group to add to)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 19901,
      status: 'pool',
      sunbedGroupId: null,
      pairId: null,
      pairedBy: null,
    } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/pool seat/i)
  })

  it('allows a GROUP-EXTRA pool seat as anchor — adds another extra to the same group', async () => {
    authenticateAsOwner()
    // A group extra: status 'pool' but already linked to a SunbedGroup.
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 19901,
      status: 'pool',
      sunbedGroupId: 'group-existing',
      pairId: null,
      pairedBy: null,
    } as any)
    // nextPoolNumber: one existing pool seat in the band (the anchor) → next is 19902
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ number: 19901 }] as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({ id: 'new-seat-2' } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')
    // Reuses the anchor's group, never creates a new SunbedGroup.
    expect(vi.mocked(prisma.sunbedGroup.create)).not.toHaveBeenCalled()
    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.sunbedGroupId).toBe('group-existing')
    expect(createCall.data.status).toBe('pool')
  })

  it('uses existing sunbedGroupId without creating a new SunbedGroup', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 10101,
      status: 'active',
      sunbedGroupId: 'group-existing',
      pairId: null,
      pairedBy: null,
    } as any)
    // nextPoolNumber: no existing pool seats in band
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({ id: 'new-seat-1' } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    // No SunbedGroup.create should have been called
    expect(vi.mocked(prisma.sunbedGroup.create)).not.toHaveBeenCalled()

    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.sunbedGroupId).toBe('group-existing')
    expect(createCall.data.status).toBe('pool')
    expect(createCall.data.number).toBe(19901) // parcel 1 first pool seat
    expect(createCall.data.locationLat).toBe('0')
    expect(createCall.data.locationLng).toBe('0')
    expect(createCall.data.schematicX).toBeNull()
    expect(createCall.data.schematicY).toBeNull()
  })

  it('self-heals an UNGROUPED anchor into its own SunbedGroup (no legacy pair pull)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 2,
      number: 20101,
      status: 'active',
      sunbedGroupId: null,
      pairId: 'pair-item-1',
      pairedBy: null,
    } as any)
    // nextPoolNumber: no existing pool seats for parcel 2
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'group-new' } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({ id: 'new-seat-2' } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    // A new SunbedGroup must have been created
    expect(vi.mocked(prisma.sunbedGroup.create)).toHaveBeenCalledWith({ data: { siteId: SITE_ID } })

    // Only the anchor joins the new group. Track 021 P1: a legacy pairId must
    // NOT drag a second seat into it — grouping is the sole pairing record, and
    // no row in any environment carries a pairId without a group.
    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    const updatedIds = updateCalls.map(c => (c[0] as any).where.id)
    expect(updatedIds).toContain(ITEM_ID)
    expect(updatedIds).not.toContain('pair-item-1')
    const updatedGroupIds = updateCalls.map(c => (c[0] as any).data.sunbedGroupId)
    expect(updatedGroupIds).toEqual(['group-new'])

    // Extra seat must be created in parcel 2's pool band
    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.number).toBe(29901) // parcel 2 first pool seat
    expect(createCall.data.sunbedGroupId).toBe('group-new')
    expect(createCall.data.group).toBe(2)
  })

  it('self-heals an ungrouped anchor even when a legacy back-ref exists (partner untouched)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 10102,
      status: 'active',
      sunbedGroupId: null,
      pairId: null,
      pairedBy: { id: 'pair-primary-1' },
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    vi.mocked(prisma.sunbedGroup.create).mockResolvedValue({ id: 'group-backref' } as any)
    vi.mocked(prisma.inventoryItem.update).mockResolvedValue({} as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({ id: 'new-seat-3' } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    const updateCalls = vi.mocked(prisma.inventoryItem.update).mock.calls
    const updatedIds = updateCalls.map(c => (c[0] as any).where.id)
    expect(updatedIds).toContain(ITEM_ID)
    expect(updatedIds).not.toContain('pair-primary-1')
  })

  it('creates the extra seat with correct band number for sequential seats', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 10101,
      status: 'active',
      sunbedGroupId: 'group-existing',
      pairId: null,
      pairedBy: null,
    } as any)
    // Two seats already in the band: seq 1 and 2
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { number: 19902 },
      { number: 19901 },
    ] as any)
    vi.mocked(prisma.inventoryItem.create).mockResolvedValue({ id: 'new-seat-4' } as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    const createCall = vi.mocked(prisma.inventoryItem.create).mock.calls[0][0]
    expect(createCall.data.number).toBe(19903) // seq 3
  })

  it('rejects when pool band is exhausted (seq > 99)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      group: 1,
      number: 10101,
      status: 'active',
      sunbedGroupId: 'group-existing',
      pairId: null,
      pairedBy: null,
    } as any)
    // Highest existing is seq 99 (number 19999)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { number: 19999 },
    ] as any)

    const res = await addSeatToGroup(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/maximum pool seats/i)
    expect(vi.mocked(prisma.inventoryItem.create)).not.toHaveBeenCalled()
  })
})

// ─── removeGroupSeat ─────────────────────────────────────────────────────────

describe('removeGroupSeat', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects a plain pool seat that has no sunbedGroupId', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'pool',
      sunbedGroupId: null,
    } as any)

    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not a group extra seat/i)
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects a regular (non-pool) active item even with a sunbedGroupId', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'active',
      sunbedGroupId: 'group-1',
    } as any)

    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not a group extra seat/i)
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects when item not found or belongs to different site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: 'other-site',
      status: 'pool',
      sunbedGroupId: 'group-1',
    } as any)

    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Item not found')
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('rejects when the seat has an active reservation today', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'pool',
      sunbedGroupId: 'group-1',
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({ id: RES_ID } as any)

    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/release the seat/i)
    expect(vi.mocked(prisma.inventoryItem.delete)).not.toHaveBeenCalled()
  })

  it('deletes the group extra seat and revalidates when free', async () => {
    const { revalidatePath } = await import('next/cache')
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'pool',
      sunbedGroupId: 'group-1',
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue(null) // no active reservation
    vi.mocked(prisma.inventoryItem.delete).mockResolvedValue({} as any)

    const res = await removeGroupSeat(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.inventoryItem.delete)).toHaveBeenCalledWith({ where: { id: ITEM_ID } })
    expect(vi.mocked(revalidatePath)).toHaveBeenCalled()
  })
})

// ─── compBed ────────────────────────────────────────────────────────────────

describe('compBed', () => {
  it('creates a comp reservation with OP_COMP, isComp:true, and paymentAmount:0', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null) // no pair

    const res = await compBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.status).toBe('paid-in-cash')
    expect(guardCall.operationalStatus).toBe('comp')
    expect(guardCall.isComp).toBe(true)
    expect(guardCall.paymentAmount).toBe(0)
    expect(guardCall.itemIds).toEqual([ITEM_ID])
    expect(guardCall.siteId).toBe(SITE_ID)
    // Guard owns the create — no direct prisma.reservation.create
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('stores guestName and notes when provided', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await compBed(SITE_ID, ITEM_ID, undefined, true, 'VIP Guest', 'Staff member')

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.guestName).toBe('VIP Guest')
    expect(guardCall.internalNotes).toBe('Staff member')
  })

  it('truncates guestName to 200 chars and notes to 500', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await compBed(SITE_ID, ITEM_ID, undefined, true, 'A'.repeat(300), 'B'.repeat(600))

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.guestName).toHaveLength(200)
    expect(guardCall.internalNotes).toHaveLength(500)
  })

  it('expands paired item via SunbedGroup when applyToPair is true', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: null,
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    await compBed(SITE_ID, ITEM_ID)

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID, 'pair-1'])
  })

  it('does NOT expand pair when applyToPair is false', async () => {
    authenticateAsOwner()

    await compBed(SITE_ID, ITEM_ID, undefined, false)
    expect(vi.mocked(prisma.inventoryItem.findUnique)).not.toHaveBeenCalled()

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID])
  })

  it('rejects when the guard returns a conflict', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await compBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await compBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await compBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── compBed — multi-day until param ────────────────────────────────────────

describe('compBed — multi-day until param', () => {
  it('falls back to today-only when until is not provided', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await compBed(SITE_ID, ITEM_ID)

    const { end: expectedTo } = siteDayBounds({}) // Madrid fallback
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('extends `to` to the end of the given until date', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')

    const res = await compBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, until)
    expect(res.status).toBe('ok')

    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('rejects an invalid until date', async () => {
    authenticateAsOwner()
    const res = await compBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/invalid date/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until in the past', async () => {
    authenticateAsOwner()
    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await compBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/past/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until more than 90 days out', async () => {
    authenticateAsOwner()
    const far = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await compBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, far)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/90 days/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── uncompBed ───────────────────────────────────────────────────────────────

describe('uncompBed', () => {
  it('pair mode: deletes the whole comp reservation via deleteMany', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await uncompBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    const deleteCall = vi.mocked(prisma.reservation.deleteMany).mock.calls[0][0]
    const where = deleteCall?.where as any
    expect(where.siteId).toBe(SITE_ID)
    expect(where.operationalStatus).toBe('comp')
    expect(where.items.some.id).toBe(ITEM_ID)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('single-seat mode: disconnects this item when reservation has >1 item', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({
      id: RES_ID,
      items: [{ id: ITEM_ID }, { id: 'pair-1' }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)

    const res = await uncompBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalledWith({
      where: { id: RES_ID },
      data: { items: { disconnect: [{ id: ITEM_ID }] } },
    })
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('single-seat mode: deletes the whole comp reservation when it has only 1 item', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue({
      id: RES_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await uncompBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalledWith({
      where: { id: RES_ID, siteId: SITE_ID },
    })
  })

  it('single-seat mode: returns ok and does nothing when no comp reservation found', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValue(null)

    const res = await uncompBed(SITE_ID, ITEM_ID, undefined, false)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await uncompBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await uncompBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })
})

// ─── holdBed ────────────────────────────────────────────────────────────────

describe('holdBed', () => {
  it('creates a hold with status=held, operationalStatus=expected, paymentAmount=0 and no checkedInAt', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null) // no pair

    const res = await holdBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.status).toBe('held')
    expect(guardCall.operationalStatus).toBe('expected')
    expect(guardCall.paymentAmount).toBe(0)
    // No checkedInAt — the guest hasn't arrived yet
    expect(guardCall).not.toHaveProperty('checkedInAt')
    expect(guardCall.itemIds).toEqual([ITEM_ID])
    expect(guardCall.siteId).toBe(SITE_ID)
    // Guard owns the create — no direct prisma.reservation.create
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('stores guestName and notes when provided', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await holdBed(SITE_ID, ITEM_ID, undefined, true, 'Maria', 'VIP table requested')

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.guestName).toBe('Maria')
    expect(guardCall.internalNotes).toBe('VIP table requested')
  })

  it('truncates guestName to 200 chars and notes to 500', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await holdBed(SITE_ID, ITEM_ID, undefined, true, 'A'.repeat(300), 'B'.repeat(600))

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.guestName).toHaveLength(200)
    expect(guardCall.internalNotes).toHaveLength(500)
  })

  it('sets from=venue-local-today-start and to=venue-local-today-end (today-only hold)', async () => {
    // With no tz fields in the mock (returns { userId: OWNER_ID }), the action falls
    // back to 'Europe/Madrid'. Compare against siteDayBounds to confirm venue-local anchoring.
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await holdBed(SITE_ID, ITEM_ID)

    const { start: expectedFrom, end: expectedTo } = siteDayBounds({})
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('expands paired item via SunbedGroup when applyToPair is true (default)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: ITEM_ID,
      pairId: null,
      sunbedGroupId: 'group-1',
      pairedBy: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ id: 'pair-1' }] as any)

    await holdBed(SITE_ID, ITEM_ID)

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID, 'pair-1'])
  })

  it('does NOT expand pair when applyToPair is false', async () => {
    authenticateAsOwner()

    await holdBed(SITE_ID, ITEM_ID, undefined, false)
    expect(vi.mocked(prisma.inventoryItem.findUnique)).not.toHaveBeenCalled()

    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toEqual([ITEM_ID])
  })

  it('rejects when the guard returns a conflict (bed already occupied)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await holdBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await holdBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await holdBed(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── cancelReservation ─────────────────────────────────────────────────────

describe('cancelReservation', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await cancelReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await cancelReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('finds the active COMPLETE reservation and sets status=canceled when not refunded', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      refundedAt: null,
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await cancelReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalledWith({
      where: { id: RES_ID },
      data: { status: 'canceled' },
    })
  })

  it('matches a QR-collected walk-in: the lookup keys on status=complete, not operationalStatus', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID, refundedAt: null } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await cancelReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    // A walk-in paid online (QR collect) is (complete, walked-in). The cancel
    // lookup filters on status=complete and does NOT constrain operationalStatus,
    // so it matches that row — paid-walk-in cancel/refund parity depends on this.
    const whereArg = (vi.mocked(prisma.reservation.findFirst).mock.calls[0]![0] as any).where
    expect(whereArg.status).toBe('complete')
    expect(whereArg).not.toHaveProperty('operationalStatus')
  })

  it('sets status=refunded when a refund was already issued (refundedAt set)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      refundedAt: new Date(),
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await cancelReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalledWith({
      where: { id: RES_ID },
      data: { status: 'refunded' },
    })
  })

  it('is idempotent: returns ok without calling update when already terminal (canceled/refunded)', async () => {
    authenticateAsOwner()
    // First findFirst (looking for COMPLETE): no match
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)
    // Second findFirst (looking for already-terminal): match
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)

    const res = await cancelReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('returns error when no active or canceled reservation found', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)

    const res = await cancelReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no active reservation found/i)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })
})

// ─── refundReservation ──────────────────────────────────────────────────────

describe('refundReservation', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await refundReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(issueReservationRefund)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await refundReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(issueReservationRefund)).not.toHaveBeenCalled()
  })

  it('issues the refund and stamps refundedAt (bed stays occupied — no status change)', async () => {
    authenticateAsOwner()
    // site.findUnique must satisfy BOTH the auth lookup (.userId) and the
    // partner-account resolution (.user.partnerAccount.userId).
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      user: { partnerAccount: { userId: 'pa-1' } },
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      paymentRef: 'tr_test123',
      refundedAt: null,
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await refundReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(issueReservationRefund)).toHaveBeenCalledWith('tr_test123', 'pa-1', { reservationId: RES_ID })
    const updateArg = vi.mocked(prisma.reservation.update).mock.calls[0]![0] as any
    expect(updateArg.where).toEqual({ id: RES_ID })
    expect(updateArg.data.refundedAt).toBeInstanceOf(Date)
    // Refund must NOT change the payment status — the bed stays occupied.
    expect(updateArg.data.status).toBeUndefined()
  })

  it('matches a QR-collected walk-in: the lookup keys on status=complete, not operationalStatus', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      user: { partnerAccount: { userId: 'pa-1' } },
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      paymentRef: 'tr_test123',
      refundedAt: null,
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await refundReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')

    // Same as cancel: a paid-online walk-in (complete, walked-in) is refundable
    // because the lookup keys on status=complete with no operationalStatus filter.
    const whereArg = (vi.mocked(prisma.reservation.findFirst).mock.calls[0]![0] as any).where
    expect(whereArg.status).toBe('complete')
    expect(whereArg).not.toHaveProperty('operationalStatus')
  })

  it('is idempotent: already-refunded reservation does not call Mollie again', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      paymentRef: 'tr_test123',
      refundedAt: new Date(),
    } as any)

    const res = await refundReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(issueReservationRefund)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('returns the provider error without stamping refundedAt when the refund fails', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      paymentRef: 'tr_test123',
      refundedAt: null,
    } as any)
    vi.mocked(issueReservationRefund).mockResolvedValueOnce({
      status: 'error',
      error: 'Mollie refund failed (422)',
    })

    const res = await refundReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/mollie refund failed/i)
    expect((res as { needsReconnect?: boolean }).needsReconnect).toBe(false)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it.each([
    ['tr_test123', true],         // Mollie 403 -> offer the Mollie re-consent
    ['stripe_cs_test123', false], // Stripe 403 -> the Mollie authorize flow can't fix it
  ])('permission failure on %s sets needsReconnect=%s', async (paymentRef, expected) => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID, paymentRef, refundedAt: null } as any)
    vi.mocked(issueReservationRefund).mockResolvedValueOnce({ status: 'error', error: 'refused', reason: 'permission' })
    const res = await refundReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect((res as { needsReconnect?: boolean }).needsReconnect).toBe(expected)
  })

  it('refunds a Stripe-collected walk-in through the same provider-neutral path', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID, paymentRef: 'stripe_cs_test123', refundedAt: null } as any)
    vi.mocked(issueReservationRefund).mockResolvedValueOnce({ status: 'ok', provider: 'stripe' })
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
    const res = await refundReservation(SITE_ID, ITEM_ID)
    expect(res.status).toBe('ok')
    expect(vi.mocked(issueReservationRefund).mock.calls[0]![0]).toBe('stripe_cs_test123')
    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalled()
  })

  it('flags needsReconnect when the refund 403s for missing permission', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      user: { partnerAccount: { userId: 'pa-1' } },
    } as any)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      paymentRef: 'tr_test123',
      refundedAt: null,
    } as any)
    vi.mocked(issueReservationRefund).mockResolvedValueOnce({
      status: 'error',
      error: 'Refunds are not enabled on this Mollie connection — reconnect Mollie to grant refund permission.',
      reason: 'permission',
    })

    const res = await refundReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('error')
    expect((res as { needsReconnect?: boolean }).needsReconnect).toBe(true)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('returns error when no paid reservation is found', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)

    const res = await refundReservation(SITE_ID, ITEM_ID)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no paid reservation found/i)
    expect(vi.mocked(issueReservationRefund)).not.toHaveBeenCalled()
  })
})

// ─── moveReservationToSeats ─────────────────────────────────────────────────

describe('moveReservationToSeats', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await moveReservationToSeats(SITE_ID, RES_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockMoveGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await moveReservationToSeats(SITE_ID, RES_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockMoveGuard).not.toHaveBeenCalled()
  })

  it('errors when destination count != reservation seat count', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'expected', items: [{ id: 'a' }],
    } as any)
    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1', 'd2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/same number of seats/i)
    expect(mockMoveGuard).not.toHaveBeenCalled()
  })

  it('relocates a single-seat reservation to the exact destination (no group expansion)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'expected', items: [{ id: 'a' }],
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([{ id: 'd1' }] as any)
    mockMoveGuard.mockResolvedValueOnce({ outcome: 'moved' } as any)

    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1'])
    expect(res.status).toBe('ok')
    expect(mockMoveGuard).toHaveBeenCalledWith(RES_ID, ['d1'])
  })

  it('relocates a 3-seat group booking (active + pool extra) to a 3-seat destination', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'walked-in', items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    } as any)
    // destination resolves to 3 real seats (2 active + 1 pool extra)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }] as any)
    mockMoveGuard.mockResolvedValueOnce({ outcome: 'moved' } as any)

    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1', 'd2', 'd3'])
    expect(res.status).toBe('ok')
    expect(mockMoveGuard).toHaveBeenCalledWith(RES_ID, ['d1', 'd2', 'd3'])
  })

  it('errors when a destination seat is not found or inactive', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'expected', items: [{ id: 'a' }],
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([] as any)
    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not available/i)
    expect(mockMoveGuard).not.toHaveBeenCalled()
  })

  it('surfaces a conflict from the guard', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'expected', items: [{ id: 'a' }],
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValueOnce([{ id: 'd1' }] as any)
    mockMoveGuard.mockResolvedValueOnce({ outcome: 'conflict' } as any)
    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved/i)
  })

  it('refuses to move a departed/terminal reservation', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, operationalStatus: 'departed', items: [{ id: 'a' }],
    } as any)
    const res = await moveReservationToSeats(SITE_ID, RES_ID, ['d1'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/completed reservation/i)
    expect(mockMoveGuard).not.toHaveBeenCalled()
  })
})

// ─── releaseHold ────────────────────────────────────────────────────────────

describe('releaseHold', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await releaseHold(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await releaseHold(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('deletes the held reservation when found (pair/default mode)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValueOnce({ count: 1 } as any)

    const res = await releaseHold(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          siteId: SITE_ID,
          status: 'held',
          items: { some: { id: ITEM_ID } },
        }),
      })
    )
  })

  it('returns ok (no-op) when no held reservation exists', async () => {
    // In pair mode, deleteMany is always called — count=0 just means nothing was there.
    // The action must NOT treat count=0 as an error (idempotent release).
    authenticateAsOwner()
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValueOnce({ count: 0 } as any)

    const res = await releaseHold(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalled()
  })
})

// ─── convertHoldToWalkIn ─────────────────────────────────────────────────────

describe('convertHoldToWalkIn', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('finds the held reservation by itemId and updates it to paid-in-cash + walked-in', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect(vi.mocked(prisma.reservation.update)).toHaveBeenCalledWith({
      where: { id: RES_ID },
      data: expect.objectContaining({
        status: 'paid-in-cash',
        operationalStatus: 'walked-in',
        checkedInAt: expect.any(Date),
      }),
    })
  })

  it('applies the passed guestName when non-empty', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, 'Maria')

    const updateData = vi.mocked(prisma.reservation.update).mock.calls[0][0].data as any
    expect(updateData.guestName).toBe('Maria')
  })

  it('does NOT set guestName when none is passed (preserves existing hold name)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined)

    const updateData = vi.mocked(prisma.reservation.update).mock.calls[0][0].data as any
    expect(updateData).not.toHaveProperty('guestName')
  })

  it('does NOT set guestName when an empty string is passed', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, '')

    const updateData = vi.mocked(prisma.reservation.update).mock.calls[0][0].data as any
    expect(updateData).not.toHaveProperty('guestName')
  })

  it('returns error when no held reservation is found for this item today', async () => {
    // Bug case: a held guest arrives on a bed that was already converted or released.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no held reservation found/i)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('queries only status=held reservations (does not match walk-in or paid bookings)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null) // simulates no held res

    await convertHoldToWalkIn(SITE_ID, ITEM_ID)

    const findFirstArgs = vi.mocked(prisma.reservation.findFirst).mock.calls[0][0] as any
    expect(findFirstArgs.where.status).toBe('held')
    expect(findFirstArgs.where.items.some.id).toBe(ITEM_ID)
    expect(findFirstArgs.where.siteId).toBe(SITE_ID)
  })

  // ── until (multi-day) extension ──

  it('today-only (no until): sets to=venue-local end-of-today in the update', async () => {
    // The hold already covers today; converting it without an end date keeps
    // the stay as today-only (to = venue end-of-today). No transaction needed.
    // With no tz fields in the mock, the action falls back to 'Europe/Madrid'.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ id: RES_ID } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    const updateData = vi.mocked(prisma.reservation.update).mock.calls[0][0].data as any
    // `to` must be set to venue-local end-of-today (Madrid fallback)
    expect(updateData.to).toBeInstanceOf(Date)
    const { end: expectedTo } = siteDayBounds({}) // fallback = 'Europe/Madrid'
    expect((updateData.to as Date).getTime()).toBe(expectedTo.getTime())
    // Must not have run the atomic availability re-check ($transaction with a callback); the only
    // transaction allowed is the batched day-row sync (array form).
    expect(vi.mocked(prisma.$transaction).mock.calls.some(([arg]) => typeof arg === 'function')).toBe(false)
  })

  it('multi-day: sets to=venue-local end of `until` day and runs atomically inside $transaction', async () => {
    // Extending beyond today must re-check availability. The $transaction mock
    // executes the callback synchronously with the same prisma mock as tx, so
    // we can verify both the hold lookup and the update in one test.
    authenticateAsOwner()
    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')

    // First findFirst (hold lookup inside tx) → found
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    // Second findFirst (conflict check inside tx) → no conflict
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until)

    expect(res.status).toBe('ok')
    // Transaction must have been called
    expect(vi.mocked(prisma.$transaction)).toHaveBeenCalled()
    // Update must set the extended to date (venue-local end of until day, Madrid fallback)
    const updateData = vi.mocked(prisma.reservation.update).mock.calls[0][0].data as any
    expect(updateData.to).toBeInstanceOf(Date)
    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    expect((updateData.to as Date).getTime()).toBe(expectedTo.getTime())
    expect(updateData.status).toBe('paid-in-cash')
    expect(updateData.operationalStatus).toBe('walked-in')
  })

  it('multi-day conflict: returns error when another booking overlaps the extended range', async () => {
    // Bug case: operator holds a bed, then tries to extend rent to overlap with a
    // future online booking. The conflict check (excluding the hold itself) must
    // catch this and reject rather than double-booking.
    authenticateAsOwner()
    const until = dayjs().add(5, 'day').format('YYYY-MM-DD')

    // First findFirst (hold lookup) → found with the item
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    // Second findFirst (conflict check) → conflicting reservation exists
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: 'conflicting-res-1',
    } as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved for part of this period/i)
    // Update must NOT have been called — conflict aborts the conversion
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('multi-day: self-exclusion — hold is excluded from its own conflict check', async () => {
    // The conflict query must carry `id: { not: hold.id }` so the hold itself
    // does not trigger a false-positive conflict with its own today range.
    authenticateAsOwner()
    const until = dayjs().add(2, 'day').format('YYYY-MM-DD')

    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      items: [{ id: ITEM_ID }],
    } as any)
    // No conflict (self correctly excluded)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until)

    expect(res.status).toBe('ok')
    // Verify the conflict query excluded the hold's own id
    const conflictArgs = vi.mocked(prisma.reservation.findFirst).mock.calls[1][0] as any
    expect(conflictArgs.where.id).toEqual({ not: RES_ID })
  })

  it('multi-day: returns error when the held reservation is not found inside transaction', async () => {
    authenticateAsOwner()
    const until = dayjs().add(2, 'day').format('YYYY-MM-DD')
    // findFirst returns null → no held reservation
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no held reservation found/i)
    expect(vi.mocked(prisma.reservation.update)).not.toHaveBeenCalled()
  })

  it('rejects an invalid until date format', async () => {
    authenticateAsOwner()
    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('rejects an until date in the past', async () => {
    authenticateAsOwner()
    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/in the past/i)
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  it('rejects an until range exceeding 90 days', async () => {
    authenticateAsOwner()
    const tooFar = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, tooFar)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/90 days/i)
    expect(vi.mocked(prisma.reservation.findFirst)).not.toHaveBeenCalled()
  })

  // ── Single-seat split path (applyToGroup=false) ──

  it('whole-convert when applyToGroup=true regardless of item count (default/Group behaviour unchanged)', async () => {
    // With applyToGroup=true (default), a 3-item hold converts in place.
    authenticateAsOwner()
    const ITEM_A = 'item-a'
    const ITEM_B = 'item-b'
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [{ id: ITEM_ID, price: null }, { id: ITEM_A, price: null }, { id: ITEM_B, price: null }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true)

    expect(res.status).toBe('ok')
    // The reservation must be updated in place (whole-hold convert).
    const updateCall = vi.mocked(prisma.reservation.update).mock.calls[0][0]
    expect(updateCall.where.id).toBe(RES_ID)
    expect((updateCall.data as any).status).toBe('paid-in-cash')
    expect((updateCall.data as any).operationalStatus).toBe('walked-in')
    // No new reservation should be created.
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('whole-convert even with applyToGroup=false when the hold has only 1 item (no split on single-seat holds)', async () => {
    // Bug guard: a single-seat hold with applyToGroup=false must still whole-convert —
    // there is nothing to split off, so the Seat branch is a no-op.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [{ id: ITEM_ID, price: null }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false)

    expect(res.status).toBe('ok')
    // Whole-convert: update in place.
    const updateCall = vi.mocked(prisma.reservation.update).mock.calls[0][0]
    expect(updateCall.where.id).toBe(RES_ID)
    expect((updateCall.data as any).status).toBe('paid-in-cash')
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('split path: today-only 3-seat hold + applyToGroup=false disconnects this seat and creates new 1-seat walk-in', async () => {
    // Core split test: a hold covering 3 beds where staff rent ONE bed individually.
    // The original hold must keep its remaining 2 beds and stay `held`; a NEW
    // reservation must be created for the one bed with `paid-in-cash`/`walked-in`.
    authenticateAsOwner()
    const ITEM_A = 'item-a'
    const ITEM_B = 'item-b'
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [
        { id: ITEM_ID, price: null },
        { id: ITEM_A, price: null },
        { id: ITEM_B, price: null },
      ],
    } as any)
    // prisma.$transaction (sequential array form) calls each op; the mock resolves both.
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
    vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'new-res-1' } as any)

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false)

    expect(res.status).toBe('ok')

    // The original hold must be disconnected (not status-changed).
    const updateCall = vi.mocked(prisma.reservation.update).mock.calls[0][0]
    expect(updateCall.where.id).toBe(RES_ID)
    const disconnectData = (updateCall.data as any).items?.disconnect
    expect(disconnectData).toEqual([{ id: ITEM_ID }])
    // The update must NOT flip the hold's status — hold keeps `held`.
    expect((updateCall.data as any).status).toBeUndefined()

    // A NEW reservation must be created for just this seat.
    const createCall = vi.mocked(prisma.reservation.create).mock.calls[0][0]
    expect((createCall.data as any).status).toBe('paid-in-cash')
    expect((createCall.data as any).operationalStatus).toBe('walked-in')
    expect((createCall.data as any).checkedInAt).toBeInstanceOf(Date)
    expect((createCall.data as any).items.connect).toEqual([{ id: ITEM_ID }])
  })

  it('split path: per-seat paymentAmount computed for this seat only (not all items)', async () => {
    // The split walk-in must record the cash for THIS seat only, not the whole group.
    // Site price 10€, item has no per-seat price override → 10€ for 1 day.
    //
    // Call order for prisma.site.findUnique:
    //   1. verifySiteOwnership → needs { userId: OWNER_ID }
    //   2. actions.ts fetches site type/price → needs { type: 'paid', price: 10 }
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)      // auth check
      .mockResolvedValueOnce({ type: 'paid', price: 10 } as any) // price fetch
    // Employee: resolve null (no employee set)
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [
        { id: ITEM_ID, price: null }, // will be split off
        { id: 'item-b', price: null },
        { id: 'item-c', price: null },
      ],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
    vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'new-res-1' } as any)

    await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false)

    // New reservation's paymentAmount must be the per-seat amount (10€), NOT 30€ (all 3).
    const createCall = vi.mocked(prisma.reservation.create).mock.calls[0][0]
    expect((createCall.data as any).paymentAmount).toBe(10)
  })

  it('split path: multi-day 3-seat hold + applyToGroup=false conflicts are caught via $transaction', async () => {
    // When `until` extends beyond today, the split path uses $transaction (callback form)
    // for the conflict check. If a conflict exists on the extended days for THIS seat,
    // the action must return an error and leave the hold untouched.
    authenticateAsOwner()
    const until = dayjs().add(2, 'day').format('YYYY-MM-DD')

    // $transaction callback: return conflict
    vi.mocked(prisma.$transaction).mockImplementationOnce(async (cb: any) => {
      // Simulate the callback receiving a tx with findFirst returning a conflict
      return cb({
        reservation: {
          findFirst: vi.fn()
            .mockResolvedValueOnce({
              id: RES_ID,
              from: dayjs().startOf('day').toDate(),
              items: [{ id: ITEM_ID, price: null }, { id: 'b', price: null }, { id: 'c', price: null }],
            })
            .mockResolvedValueOnce({ id: 'conflicting-res' }), // conflict found
          update: vi.fn(),
          create: vi.fn(),
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
      })
    })

    const res = await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until, undefined, false)

    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved/i)
  })

  it('2-of-3 subset split (today-only): creates ONE walk-in with both seats, hold keeps 1', async () => {
    // Bulk Rent: 2 seats selected from a 3-seat hold. Expected:
    //   - hold keeps 1 remaining seat (still held)
    //   - ONE new walk-in with the 2 selected seats
    //   - new walk-in's paymentAmount = 2 seats × site price
    authenticateAsOwner()
    const ITEM_B = 'item-b'
    const ITEM_C = 'item-c'
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [
        { id: ITEM_ID, price: null },
        { id: ITEM_B, price: null },
        { id: ITEM_C, price: null },
      ],
    } as any)
    // $transaction (sequential array form): update + create
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
    vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'new-subset-res' } as any)

    // applyToGroup=false + splitItemIds covering 2 of 3 seats
    const res = await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false,
      [ITEM_ID, ITEM_B],
    )
    expect(res.status).toBe('ok')

    // Hold: disconnect the 2-seat subset
    const updateCall = vi.mocked(prisma.reservation.update).mock.calls[0][0]
    expect(updateCall.where.id).toBe(RES_ID)
    const disconnect = (updateCall.data as any).items?.disconnect as { id: string }[]
    expect(disconnect).toHaveLength(2)
    expect(disconnect).toEqual(expect.arrayContaining([{ id: ITEM_ID }, { id: ITEM_B }]))
    // Hold must NOT flip to walked-in
    expect((updateCall.data as any).status).toBeUndefined()

    // ONE new reservation with both seats
    const createCall = vi.mocked(prisma.reservation.create).mock.calls[0][0]
    expect((createCall.data as any).status).toBe('paid-in-cash')
    expect((createCall.data as any).operationalStatus).toBe('walked-in')
    const connect = (createCall.data as any).items?.connect as { id: string }[]
    expect(connect).toHaveLength(2)
    expect(connect).toEqual(expect.arrayContaining([{ id: ITEM_ID }, { id: ITEM_B }]))
    // Exactly ONE new reservation created (not two)
    expect(vi.mocked(prisma.reservation.create).mock.calls).toHaveLength(1)
  })

  it('subset covering all hold items (today-only): whole-convert, no split', async () => {
    // If all 3 seats are passed in splitItemIds, it should fall through to whole-convert.
    authenticateAsOwner()
    const ITEM_B = 'item-b'
    const ITEM_C = 'item-c'
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: dayjs().startOf('day').toDate(),
      items: [
        { id: ITEM_ID, price: null },
        { id: ITEM_B, price: null },
        { id: ITEM_C, price: null },
      ],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false,
      [ITEM_ID, ITEM_B, ITEM_C],  // ALL 3 seats → whole-convert
    )
    expect(res.status).toBe('ok')
    // Whole-convert: update in place (no create)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
    const updateCall = vi.mocked(prisma.reservation.update).mock.calls[0][0]
    expect(updateCall.where.id).toBe(RES_ID)
    expect((updateCall.data as any).status).toBe('paid-in-cash')
  })
})

// ─── reserveItem: cash/card payment fork ────────────────────────────────────

describe('reserveItem — cash/card till fork', () => {
  /**
   * Mock a paid-site owner for reserveItem. Call order for prisma.site.findUnique:
   *   1. verifySiteOwnership (requireSiteOwner) → { userId: OWNER_ID }
   *   2. Promise.all type/price fetch → { type: 'paid', price: 20, ... }
   * inventoryItem.findUnique: null (no pair → getGroupMemberIds returns [])
   * inventoryItem.findMany: price rows (one item, null price → falls back to site.price=20)
   *
   * NOTE: uses mockResolvedValue (persistent) NOT mockResolvedValueOnce so the Once queue
   * is not polluted across tests (vi.clearAllMocks() clears call history but NOT the Once queue).
   */
  function setupPaidSiteForReserveItem() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    // Two consecutive Once values for site.findUnique — needed because the action
    // calls it twice (ownership then type/price). Once values drain in order, and
    // vi.clearAllMocks() does NOT purge the queue, so this helper is designed to
    // be called once per test with fresh beforeEach clearing only call history.
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)
      .mockResolvedValueOnce({
        type: 'paid', price: 20, timeZone: null, locationLat: null, locationLng: null,
      } as any)
    // Use mockResolvedValue (not Once) for single-call mocks to avoid queue leakage.
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null) // no pair
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    // Do NOT mock employee.findUnique — employeeId=undefined causes early return,
    // so the mock would never be consumed and would pollute subsequent tests.
  }

  it('records a TillEntry when recordCashSettlement=true on a paid site', async () => {
    setupPaidSiteForReserveItem()
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-cash-1' })

    const res = await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true,
    )

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-cash-1')
    const mockRecord = vi.mocked(recordSettlement)
    expect(mockRecord).toHaveBeenCalledOnce()
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: SITE_ID,
        reservationId: 'r-cash-1',
        amount: 20,
      }),
    )
  })

  it('does NOT record a TillEntry when recordCashSettlement=false (card/QR path)', async () => {
    setupPaidSiteForReserveItem()
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-card-1' })

    const res = await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, false,
    )

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-card-1')
    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('does NOT record a TillEntry on a free site even when recordCashSettlement=true', async () => {
    // Free site → paymentAmount=0 → settlement guard skips
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)
      .mockResolvedValueOnce({ type: 'free', price: null, timeZone: null, locationLat: null, locationLng: null } as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-free-1' })

    await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true,
    )

    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('returns reservationId from the guard in the ok response', async () => {
    // A basic (existing-behaviour) call now always returns reservationId
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([])
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-id-check' })

    const res = await reserveItem(SITE_ID, ITEM_ID)

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-id-check')
  })

  it('issues a PARTNER-only cash receipt when immediate cash is taken (recordCashSettlement=true)', async () => {
    // At immediate-cash walk-in creation, a PARTNER receipt must be issued so the
    // sale has an audit trail without waiting for a separate Settle action.
    setupPaidSiteForReserveItem()
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-receipt-1' })

    const res = await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true,
    )

    expect(res.status).toBe('ok')
    expect(mockProcessConfirmedReservation).toHaveBeenCalledOnce()
    expect(mockProcessConfirmedReservation).toHaveBeenCalledWith('r-receipt-1', { skipCommission: true, skipEmail: true })
  })

  it('does NOT issue a receipt when recordCashSettlement=false (card/QR path)', async () => {
    // Card/QR path gets its invoice via the normal online flow after Mollie settles.
    setupPaidSiteForReserveItem()
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-card-no-receipt' })

    await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, false,
    )

    expect(mockProcessConfirmedReservation).not.toHaveBeenCalled()
  })

  it('does NOT fail if receipt generation throws (non-blocking)', async () => {
    // Receipt failure must not roll back or error the immediate cash walk-in.
    setupPaidSiteForReserveItem()
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-error-1' })
    mockProcessConfirmedReservation.mockRejectedValueOnce(new Error('DB timeout'))

    const res = await reserveItem(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true,
    )

    expect(res.status).toBe('ok')
  })
})

// ─── convertHoldToWalkIn: cash/card payment fork ─────────────────────────────

describe('convertHoldToWalkIn — cash/card till fork', () => {
  /**
   * Mock a paid-site owner for convertHoldToWalkIn. Call order for prisma.site.findUnique:
   *   1. verifySiteOwnership (requireSiteOwner) → { userId: OWNER_ID }
   *   2. actions.ts fetches site type/price → { type: 'paid', price: 15, ... }
   *
   * Uses mockResolvedValue (persistent) for single-call mocks to avoid Once queue
   * pollution across tests (vi.clearAllMocks() only clears call history, not the Once queue).
   */
  function setupPaidSiteForConvert() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)
      .mockResolvedValueOnce({
        type: 'paid', price: 15, timeZone: null, locationLat: null, locationLng: null,
      } as any)
    // employee.findUnique IS called by resolveEmployeeId for convertHoldToWalkIn because
    // the employeeId param is provided via currentWorkerId; here we pass undefined so
    // resolveEmployeeId returns early without calling findUnique — don't mock it.
    // Use mockResolvedValue (persistent) for safety.
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
  }

  it('records TillEntry for today-only whole-hold with recordCashSettlement=true', async () => {
    setupPaidSiteForConvert()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: null,
      items: [{ id: ITEM_ID, price: null }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, true,
    )

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe(RES_ID)
    const mockRecord = vi.mocked(recordSettlement)
    expect(mockRecord).toHaveBeenCalledOnce()
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: SITE_ID,
        reservationId: RES_ID,
        amount: 15,
      }),
    )
  })

  it('does NOT record TillEntry when recordCashSettlement=false (card path)', async () => {
    setupPaidSiteForConvert()
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: null,
      to: new Date('2026-12-17T21:59:59Z'), checkedInAt: null, paymentAmount: 0, guestName: null, employeeId: null,
      items: [{ id: ITEM_ID, price: null }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    const res = await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, false,
    )

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe(RES_ID)
    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('today-only seat-split path: records TillEntry with the new subset reservation id', async () => {
    setupPaidSiteForConvert()
    // 3-seat hold; split off ITEM_ID only
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: null,
      items: [
        { id: ITEM_ID, price: null },
        { id: 'item-b', price: null },
        { id: 'item-c', price: null },
      ],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
    vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'split-res-1' } as any)

    const res = await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true,
    )

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('split-res-1')
    const mockRecord = vi.mocked(recordSettlement)
    expect(mockRecord).toHaveBeenCalledOnce()
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: SITE_ID,
        reservationId: 'split-res-1',
        amount: 15,
      }),
    )
  })

  it('does NOT record TillEntry on free site even when recordCashSettlement=true', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)
      .mockResolvedValueOnce({ type: 'free', price: null, timeZone: null, locationLat: null, locationLng: null } as any)
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
      id: RES_ID,
      from: null,
      items: [{ id: ITEM_ID, price: null }],
    } as any)
    vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)

    await convertHoldToWalkIn(
      SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, true,
    )

    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })
})

// ─── Regression: group-attached pool seat cascades through reserveItem ────────

// ─── Collect rollback marker (founder 2026-12-17) ────────────────────────────
//
// A staff CARD seating on a PAID site carries a marker (in the SAME write that creates / converts
// the row) so a failed / cancelled / interrupted payment leaves the sunbed as it was. Cash seatings,
// free sites and €0 stays carry none, and the field is OMITTED (never a bare null).

describe('collect rollback marker — written with the seating', () => {
  const FRESH = { v: 1, mode: 'delete' }
  const HOLD_BEFORE = {
    id: RES_ID,
    from: new Date('2026-12-17T00:00:00Z'),
    to: new Date('2026-12-17T21:59:59Z'),
    checkedInAt: null,
    paymentAmount: 0,
    guestName: 'Held Hanna',
    employeeId: 'emp-1',
  }
  const PAID_SITE = { type: 'paid', price: 20, timeZone: null, locationLat: null, locationLng: null }

  function paidSite(site: Record<string, unknown> = PAID_SITE) {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique)
      .mockResolvedValueOnce({ userId: OWNER_ID } as any)
      .mockResolvedValueOnce(site as any)
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
  }
  const guardArg = () => mockGuard.mock.calls.at(-1)![0] as any

  describe('reserveItem', () => {
    it('card on a paid site: the fresh-walk-in marker rides in the create', async () => {
      paidSite()
      mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r1' })
      await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, false)
      expect(guardArg().collectRollback).toEqual(FRESH)
    })
    it('cash on a paid site: no marker field at all', async () => {
      paidSite()
      mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r1' })
      await reserveItem(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, true)
      expect(guardArg()).not.toHaveProperty('collectRollback')
    })
    it('free site: no marker field', async () => {
      paidSite({ type: 'free', price: null, timeZone: null, locationLat: null, locationLng: null })
      mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r1' })
      await reserveItem(SITE_ID, ITEM_ID)
      expect(guardArg()).not.toHaveProperty('collectRollback')
    })
  })

  describe('reserveItems', () => {
    it('card on a paid site: marker; cash: none', async () => {
      paidSite()
      mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r1' })
      await reserveItems(SITE_ID, [ITEM_ID, 'item-b'], undefined, undefined, undefined, undefined, undefined, false)
      expect(guardArg().collectRollback).toEqual(FRESH)

      paidSite()
      mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r2' })
      await reserveItems(SITE_ID, [ITEM_ID, 'item-b'], undefined, undefined, undefined, undefined, undefined, true)
      expect(guardArg()).not.toHaveProperty('collectRollback')
    })
  })

  describe('convertHoldToWalkIn — today\'s ReservationDay row follows the in-place conversion', () => {
    // Bug found by a browser test: a hold converted in place left today's ReservationDay row at
    // `expected`. The machine derives occupancy from that row, so an immediate collect.start was
    // rejected ("can only be collected for an unsettled walk-in") and the rollback could not undo it.
    const dayUpserts = () => vi.mocked(prisma.reservationDay.upsert).mock.calls.map((c) => (c[0] as any))
    const until = () => dayjs().add(2, 'day').format('YYYY-MM-DD')

    it.each([
      ['today only', undefined],
      ['extended until (transaction)', 'x'],
    ])('in place, card, %s: writes today\'s day row as walked-in', async (_n, u) => {
      paidSite()
      vi.mocked(prisma.reservationDay.upsert).mockClear()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
      if (u === 'x') vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce(null) // conflict check inside the tx
      vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)
      vi.mocked(prisma.reservationDay.upsert).mockResolvedValue({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, u === 'x' ? until() : undefined, undefined, true, undefined, false)
      const writes = dayUpserts()
      expect(writes).toHaveLength(1)
      expect(writes[0].where.reservationId_date.reservationId).toBe(RES_ID)
      expect(writes[0].update.operationalStatus).toBe('walked-in')
      expect(writes[0].create.operationalStatus).toBe('walked-in')
    })

    it('cash conversions sync the day row too (same staleness for any in-place conversion)', async () => {
      paidSite()
      vi.mocked(prisma.reservationDay.upsert).mockClear()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, true)
      expect(dayUpserts()).toHaveLength(1)
    })

    it('a subset split creates a NEW row (no stale day row exists): no day write', async () => {
      paidSite()
      vi.mocked(prisma.reservationDay.upsert).mockClear()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
        ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }, { id: 'item-b', price: null }],
      } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValue({} as any)
      vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'child' } as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, false)
      expect(dayUpserts()).toHaveLength(0)
    })
  })

  describe('convertHoldToWalkIn (card)', () => {
    const until = () => dayjs().add(2, 'day').format('YYYY-MM-DD')

    it('in place, today only: restoreHold marker snapshots the hold BEFORE the conversion', async () => {
      paidSite()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, false)
      const data = (vi.mocked(prisma.reservation.update).mock.calls[0]![0] as any).data
      expect(data.collectRollback).toEqual({
        v: 1, mode: 'restoreHold',
        hold: { to: HOLD_BEFORE.to.toISOString(), checkedInAt: null, paymentAmount: 0, guestName: 'Held Hanna', employeeId: 'emp-1' },
      })
      // The snapshot is the OLD `to`, not the conversion's.
      expect(data.to).not.toEqual(HOLD_BEFORE.to)
    })

    it('in place, extended `until` (transaction): same restoreHold marker', async () => {
      paidSite()
      vi.mocked(prisma.reservation.findFirst)
        .mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
        .mockResolvedValueOnce(null)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until(), undefined, true, undefined, false)
      const data = (vi.mocked(prisma.reservation.update).mock.calls[0]![0] as any).data
      expect(data.collectRollback).toMatchObject({ v: 1, mode: 'restoreHold', hold: { to: HOLD_BEFORE.to.toISOString() } })
    })

    it('subset split (today): the child carries mergeIntoHold -> the parent hold', async () => {
      paidSite()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({
        ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }, { id: 'item-b', price: null }],
      } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'child' } as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, false, undefined, false)
      const data = (vi.mocked(prisma.reservation.create).mock.calls[0]![0] as any).data
      expect(data.collectRollback).toEqual({ v: 1, mode: 'mergeIntoHold', parentId: RES_ID })
    })

    it('subset split (extended until, transaction): the child carries mergeIntoHold', async () => {
      paidSite()
      vi.mocked(prisma.reservation.findFirst)
        .mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }, { id: 'item-b', price: null }] } as any)
        .mockResolvedValueOnce(null)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      vi.mocked(prisma.reservation.create).mockResolvedValueOnce({ id: 'child' } as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, until(), undefined, false, undefined, false)
      const data = (vi.mocked(prisma.reservation.create).mock.calls[0]![0] as any).data
      expect(data.collectRollback).toEqual({ v: 1, mode: 'mergeIntoHold', parentId: RES_ID })
    })

    it('cash conversion (any branch) and free sites: no marker field', async () => {
      paidSite()
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, true)
      expect((vi.mocked(prisma.reservation.update).mock.calls[0]![0] as any).data).not.toHaveProperty('collectRollback')

      vi.mocked(prisma.reservation.update).mockClear()
      paidSite({ type: 'free', price: null, timeZone: null, locationLat: null, locationLng: null })
      vi.mocked(prisma.reservation.findFirst).mockResolvedValueOnce({ ...HOLD_BEFORE, items: [{ id: ITEM_ID, price: null }] } as any)
      vi.mocked(prisma.reservation.update).mockResolvedValueOnce({} as any)
      await convertHoldToWalkIn(SITE_ID, ITEM_ID, undefined, undefined, undefined, undefined, true, undefined, false)
      expect((vi.mocked(prisma.reservation.update).mock.calls[0]![0] as any).data).not.toHaveProperty('collectRollback')
    })
  })
})

describe('reserveItem cascade regression: pool seat with sunbedGroupId', () => {
  it('group-extra pool seat cascades sibling members via getGroupMemberIds when applyToPair=true', async () => {
    // This tests that a pool seat (status='pool') WITH a sunbedGroupId correctly
    // triggers the SunbedGroup cascade path in getGroupMemberIds, meaning the
    // sibling regular seat (status='active') gets co-reserved when the pool seat
    // is the reservation anchor.
    authenticateAsOwner()

    const POOL_SEAT_ID = 'pool-seat-1'
    const SIBLING_ID = 'sibling-active-1'
    const GROUP_ID = 'group-1'

    // getGroupMemberIds: pool seat has a sunbedGroupId
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue({
      id: POOL_SEAT_ID,
      pairId: null,
      sunbedGroupId: GROUP_ID,
      pairedBy: null,
    } as any)

    // getGroupMemberIds: findMany for other members of the group (the regular sibling)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { id: SIBLING_ID },
    ] as any)

    const res = await reserveItem(SITE_ID, POOL_SEAT_ID, 'Guest', undefined, undefined, undefined, true)
    expect(res.status).toBe('ok')

    // getGroupMemberIds must have used the sunbedGroupId path (findMany was called)
    expect(vi.mocked(prisma.inventoryItem.findMany)).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ sunbedGroupId: GROUP_ID }),
      })
    )

    // Both the pool seat AND the sibling must reach the guard
    const guardCall = mockGuard.mock.calls[0][0]
    expect(guardCall.itemIds).toContain(POOL_SEAT_ID)
    expect(guardCall.itemIds).toContain(SIBLING_ID)
    // prisma.reservation.create must NOT be called directly
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })
})

// ─── removeFailedReservation ─────────────────────────────────────────────────

describe('removeFailedReservation', () => {
  it('deletes a reservation with canonical payment_failed status and returns ok', async () => {
    // Bug case: Mollie payment fails → user app stamps 'payment_failed'; seat is
    // orphaned until staff manually removes it.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'payment_failed',
    } as any)
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalledWith({
      where: { id: RES_ID, siteId: SITE_ID },
    })
  })

  it('deletes a legacy "error" reservation and returns ok', async () => {
    // Legacy rows written before the canonical constant was introduced.
    // The guard must accept 'error' in addition to 'payment_failed'.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'error',
    } as any)
    vi.mocked(prisma.reservation.deleteMany).mockResolvedValue({ count: 1 } as any)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')

    expect(vi.mocked(prisma.reservation.deleteMany)).toHaveBeenCalledWith({
      where: { id: RES_ID, siteId: SITE_ID },
    })
  })

  it('rejects when the reservation status is complete (paid booking — must never be deleted)', async () => {
    // Safety guard: a paid booking with status='complete' must NOT be removable
    // via this action regardless of what the client sends.
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'complete',
    } as any)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not in a failed-payment state/i)
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('rejects when the reservation status is held (staff hold — not a failed payment)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'held',
    } as any)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not in a failed-payment state/i)
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('returns error when reservation is not found', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue(null)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Reservation not found')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('returns error when reservation belongs to a different site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: 'other-site',
      status: 'payment_failed',
    } as any)

    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Reservation not found')
    expect(vi.mocked(prisma.reservation.deleteMany)).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(vi.mocked(prisma.reservation.findUnique)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await removeFailedReservation(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(vi.mocked(prisma.reservation.findUnique)).not.toHaveBeenCalled()
  })
})

// ─── collectReservationPayment / getCollectStatus / cancelCollection ─────────

const COLLECT_FROM = new Date('2026-06-18T00:00:00.000Z')
const COLLECT_TO = new Date('2026-06-18T23:59:59.000Z') // ~1 day → round() = 1
const mockCreatePayment = vi.mocked(createReservationMolliePayment)
const mockReverify = vi.mocked(reverifyAndFinalizeReservation)

function walkInForCollect(overrides: Record<string, any> = {}) {
  return {
    siteId: SITE_ID,
    status: 'paid-in-cash',
    operationalStatus: 'walked-in',
    from: COLLECT_FROM,
    to: COLLECT_TO,
    items: [{ price: 10 }, { price: 10 }],
    site: { type: 'paid', price: 8 },
    ...overrides,
  }
}

describe('staff payments need a plan (not subscribed → refused before anything runs)', () => {
  it('collect (QR / card at the venue), cash settle and cash walk-in rentals are refused', async () => {
    const { checkChargeAllowed } = await import('@repo/data/plan-gate')
    vi.mocked(checkChargeAllowed).mockResolvedValue({ allowed: false, feature: 'ONLINE_PAYMENTS', message: 'x' } as any)
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)

    const collect = await collectReservationPayment(SITE_ID, RES_ID)
    expect(collect).toMatchObject({ status: 'error', errors: [expect.stringMatching(/Subscribe/)] })
    const settle = await settleReservation(SITE_ID, RES_ID, 20)
    expect(settle).toMatchObject({ status: 'error', errors: [expect.stringMatching(/Subscribe/)] })
    const rental = await createWalkInRental({ siteId: SITE_ID, items: [{ rentalItemId: 'ri', quantity: 1 }], durationType: 'days', paymentType: 'cash' })
    expect(rental).toMatchObject({ status: 'error', errors: [expect.stringMatching(/Subscribe/)] })
    expect(mockApply).not.toHaveBeenCalled()
    expect(vi.mocked(checkChargeAllowed).mock.calls.map((c) => c[0])).toEqual(['card-present', 'cash', 'cash'])
    vi.mocked(checkChargeAllowed).mockResolvedValue({ allowed: true } as any)
  })
})

describe('collectReservationPayment (machine-delegating)', () => {
  const CONSUMER = 'https://consumer.example'
  beforeEach(() => { process.env.CONSUMER_APP_URL = CONSUMER })

  it('delegates to collect.start with URL builders; returns amount + checkoutUrl', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { amount: 17, checkoutUrl: 'https://mollie/checkout' },
    } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect((res as any).amount).toBe(17)
    expect((res as any).checkoutUrl).toBe('https://mollie/checkout')
    expect(res).not.toHaveProperty('guestTotal') // legacy / fee-free: no guest fee fields

    const [id, event, opts] = mockApply.mock.calls[0]!
    expect(id).toBe(RES_ID)
    expect(event).toBe('collect.start')
    // The MACHINE mints the anonId — the action passes a redirect BUILDER.
    const url = (opts as any).collect.buildRedirectUrl('anon-123')
    expect(url).toContain('/payment/complete?reservationId=' + RES_ID)
    expect(url).toContain('anonId=anon-123')
    expect((opts as any).collect.webhookUrl).toBe(CONSUMER + '/api/webhooks/mollie')
  })

  it.each([
    ['QR', { checkoutUrl: 'https://mollie/checkout' }, undefined],
    ['demo', { demo: true }, undefined],
    ['card', { card: true }, { method: 'card' as const, terminalId: 't1' }],
  ])('%s: returns guestTotal + guestServiceFee next to the VENUE amount', async (_n, extra, opts) => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { amount: 10, guestServiceFee: 0.49, guestTotal: 10.49, ...extra },
    } as any)
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, opts)
    expect(res.amount).toBe(10)
    expect(res.guestServiceFee).toBe(0.49)
    expect(res.guestTotal).toBe(10.49)
  })

  it('tap-to-pay: returns the guest fee fields', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, paymentProvider: 'stripe' } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ country: 'FI' } as any)
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { amount: 10, guestServiceFee: 0.49, guestTotal: 10.49, tapToPay: {} },
    } as any)
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res).toMatchObject({ amount: 10, guestServiceFee: 0.49, guestTotal: 10.49 })
  })

  it('D6 closed at action level: a settled walk-in is a machine reject → error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'walkin', pay: 'settled', occ: 'present', released: false },
      event: 'collect.start', reason: 'no matching transition (must-reject cell)',
    } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
  })

  it('surfaces a provider effect failure (machine already reverted to cash)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'effect-failed', effect: 'mollieCreate', event: 'collect.start', error: 'boom',
    } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('boom')
  })

  it('card method passes method/terminalId through to collect.start, skipping the CONSUMER_APP_URL precondition', async () => {
    delete process.env.CONSUMER_APP_URL // card must not need it, unlike QR
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { amount: 17, card: true },
    } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'card', terminalId: 'term-1' })
    expect(res.status).toBe('ok')
    expect((res as any).amount).toBe(17)
    expect((res as any).card).toBe(true)
    expect((res as any).checkoutUrl).toBeUndefined()

    const [id, event, opts] = mockApply.mock.calls[0]!
    expect(id).toBe(RES_ID)
    expect(event).toBe('collect.start')
    expect((opts as any).collect).toEqual({ demo: false, method: 'card', terminalId: 'term-1' })
  })

  it('missing terminalId with method:card errors before touching the machine', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'card' })
    expect(res.status).toBe('error')
    expect(mockApply).not.toHaveBeenCalled()
  })

  it('a card effect-failed maps to {status: error}', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'effect-failed', effect: 'vivaSale', event: 'collect.start', error: 'terminal offline',
    } as any)

    const res = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'card', terminalId: 'term-1' })
    expect(res.status).toBe('error')
    expect(res.errors).toContain('terminal offline')
  })
})

describe('collectReservationPayment — tap-to-pay (Stripe Terminal)', () => {
  const INTENT = {
    paymentIntentId: 'pi_1', clientSecret: 'pi_1_secret', stripeAccount: 'acct_1',
    locationId: 'tml_1', currency: 'eur',
  }
  function asStripeVenue(provider: string | null = 'stripe', country: string | null = 'FI') {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, paymentProvider: provider } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ country } as any)
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
  }

  it('happy path: passes method tap-to-pay to the machine and returns the tapToPay intent', async () => {
    asStripeVenue()
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { amount: 17, tapToPay: INTENT },
    } as any)

    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res).toEqual({ status: 'ok', amount: 17, tapToPay: INTENT })
    const [id, event, opts] = mockApply.mock.calls[0]!
    expect(id).toBe(RES_ID)
    expect(event).toBe('collect.start')
    expect((opts as any).collect).toEqual({ method: 'tap-to-pay', demo: false })
  })

  it('demo outcome maps to the existing demo shape', async () => {
    asStripeVenue()
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any, data: { amount: 17, demo: true },
    } as any)
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res).toEqual({ status: 'ok', amount: 17, demo: true })
  })

  it('rejects when the effective provider is not stripe, without touching the machine', async () => {
    asStripeVenue('mollie')
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Tap to Pay is not available for this venue')
    expect(mockApply).not.toHaveBeenCalled()
  })

  it('rejects when the venue country has no Stripe Tap to Pay', async () => {
    asStripeVenue('stripe', 'ZZ')
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res.errors).toContain('Tap to Pay is not available for this venue')
    expect(mockApply).not.toHaveBeenCalled()
  })

  it('effect-failed maps to a generic error (no provider detail leaked)', async () => {
    asStripeVenue()
    mockApply.mockResolvedValueOnce({
      outcome: 'effect-failed', effect: 'stripeTerminalIntent', event: 'collect.start', error: 'acct_1 secret detail',
    } as any)
    const res: any = await collectReservationPayment(SITE_ID, RES_ID, undefined, { method: 'tap-to-pay' })
    expect(res.status).toBe('error')
    expect(JSON.stringify(res)).not.toContain('acct_1')
  })
})

describe('getStripeConnectionToken', () => {
  function asOwnerWithAccount(account: Record<string, any> | null) {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID, id: SITE_ID, name: 'Beach', stripeTerminalLocationId: null,
    } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue(account as any)
  }

  it('returns secret + locationId for a connected venue, using the partner address for the location', async () => {
    asOwnerWithAccount({
      stripeConnectAccountId: 'acct_1', stripeConnectChargesEnabled: true,
      address: '1 Beach Rd', city: 'Helsinki', postalCode: '00100', country: 'fi',
    })
    vi.mocked(ensureTerminalLocation).mockResolvedValue('tml_1')
    vi.mocked(createConnectionToken).mockResolvedValue('pst_secret')

    const res = await getStripeConnectionToken(SITE_ID)
    expect(res).toEqual({ status: 'ok', secret: 'pst_secret', locationId: 'tml_1' })
    expect(vi.mocked(ensureTerminalLocation)).toHaveBeenCalledWith(
      expect.objectContaining({ id: SITE_ID, address: '1 Beach Rd', country: 'FI' }), 'acct_1',
    )
    expect(vi.mocked(createConnectionToken)).toHaveBeenCalledWith('acct_1', 'tml_1')
  })

  it('errors when Stripe is not connected / charges not enabled', async () => {
    asOwnerWithAccount({ stripeConnectAccountId: 'acct_1', stripeConnectChargesEnabled: false })
    const res: any = await getStripeConnectionToken(SITE_ID)
    expect(res.status).toBe('error')
    expect(vi.mocked(createConnectionToken)).not.toHaveBeenCalled()
  })

  it('maps a Stripe failure to a generic error', async () => {
    asOwnerWithAccount({ stripeConnectAccountId: 'acct_1', stripeConnectChargesEnabled: true, country: 'FI' })
    vi.mocked(ensureTerminalLocation).mockRejectedValue(new Error('stripe down acct_1'))
    const res: any = await getStripeConnectionToken(SITE_ID)
    expect(res.status).toBe('error')
    expect(JSON.stringify(res)).not.toContain('acct_1')
  })
})

describe('getCollectStatus (machine pay.fail for the revert)', () => {
  it('finalizes a processing payment that verified as paid → complete (no machine call)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x',
    } as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'complete' } as any)

    const res = await getCollectStatus(SITE_ID, RES_ID)
    expect(res.paymentStatus).toBe('complete')
    expect(mockApply).not.toHaveBeenCalled()
  })

  it('routes a FAILED verification through the machine pay.fail row (collecting → unsettled cash)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x',
    } as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)

    const res = await getCollectStatus(SITE_ID, RES_ID)
    expect(res.paymentStatus).toBe('failed')
    // Bound to the verified ref (track 036 G3): a late failure of an OLD attempt cannot wipe a new one.
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'pay.fail', { ref: 'tr_x' })
  })

  it('a pay.fail the machine refuses as a stale ref is a no-op re-read, not an error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique)
      .mockResolvedValueOnce({ siteId: SITE_ID, status: 'processing', paymentRef: 'viva_old' } as any)
      // the re-read: a NEWER attempt is now in flight on the reservation
      .mockResolvedValueOnce({ status: 'processing', paymentRef: 'viva_new' } as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)
    mockApply.mockResolvedValueOnce({ outcome: 'rejected', reason: 'stale ref' } as any)

    const res: any = await getCollectStatus(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(res.paymentStatus).toBe('processing')
  })

  it('a concurrent change that completed the payment reads back as complete', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique)
      .mockResolvedValueOnce({ siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x' } as any)
      .mockResolvedValueOnce({ status: 'complete', paymentRef: 'tr_x' } as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'failed' } as any)
    mockApply.mockResolvedValueOnce({ outcome: 'rejected', reason: 'concurrent change' } as any)

    const res: any = await getCollectStatus(SITE_ID, RES_ID)
    expect(res).toMatchObject({ status: 'ok', paymentStatus: 'complete' })
  })

  it('leaves an undecided provider outcome alone (no pay.fail)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing', paymentRef: 'viva_x',
    } as any)
    vi.mocked(reverifyAndFinalizeReservation).mockResolvedValue({ settled: 'pending' } as any)
    const res: any = await getCollectStatus(SITE_ID, RES_ID)
    expect(res.paymentStatus).toBe('processing')
    expect(mockApply).not.toHaveBeenCalled()
  })
})

describe('cancelCollection (machine collect.abandon — D5: never deletes)', () => {
  it('delegates a processing collection to collect.abandon and passes the outcome through', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing',
    } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { paymentStatus: 'cash' },
    } as any)

    const res = await cancelCollection(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect((res as any).paymentStatus).toBe('cash')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'collect.abandon', { collect: { terminalId: undefined } })
  })

  it('binds collect.abandon to the ref staff are looking at and treats a stale-ref rejection as a re-read', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique)
      .mockResolvedValueOnce({ siteId: SITE_ID, status: 'processing', paymentRef: 'viva_old' } as any)
      .mockResolvedValueOnce({ status: 'processing', paymentRef: 'viva_new' } as any)
    mockApply.mockResolvedValueOnce({ outcome: 'rejected', reason: 'stale ref' } as any)

    const res: any = await cancelCollection(SITE_ID, RES_ID)
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'collect.abandon', {
      collect: { terminalId: undefined },
      ref: 'viva_old',
    })
    expect(res).toMatchObject({ status: 'ok', paymentStatus: 'processing' })
  })

  it('passes opts.terminalId through to collect.abandon', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing',
    } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { paymentStatus: 'cash' },
    } as any)

    await cancelCollection(SITE_ID, RES_ID, undefined, { terminalId: 'term-1' })
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'collect.abandon', { collect: { terminalId: 'term-1' } })
  })

  it('maps a racing card abort (still processing) through — the modal keeps polling', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing',
    } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: {} as any, state: {} as any,
      data: { paymentStatus: 'processing' },
    } as any)

    const res = await cancelCollection(SITE_ID, RES_ID, undefined, { terminalId: 'term-1' })
    expect(res.status).toBe('ok')
    expect((res as any).paymentStatus).toBe('processing')
  })

  it('a paid race resolves as complete (the machine reports the pay.confirm row)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'processing',
    } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'applied', transition: { event: 'pay.confirm' } as any, state: {} as any,
      data: { paymentStatus: 'complete' },
    } as any)

    const res = await cancelCollection(SITE_ID, RES_ID)
    expect((res as any).paymentStatus).toBe('complete')
  })

  it('is a no-op passthrough for a reservation that is not mid-collection', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID, status: 'paid-in-cash',
    } as any)

    const res = await cancelCollection(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect((res as any).paymentStatus).toBe('cash')
    expect(mockApply).not.toHaveBeenCalled()
  })
})

// ─── splitWalkInSeat ─────────────────────────────────────────────────────────

const SPLIT_ITEM_ID_B = 'item-b'
const SPLIT_ITEM_ID_C = 'item-c'

/** Build a 3-seat cash walk-in stub. */
function walkInResStub(overrides: Partial<{
  status: string
  operationalStatus: string
  itemCount: number
  siteType: string
}> = {}) {
  const { status = 'paid-in-cash', operationalStatus = 'walked-in', itemCount = 3, siteType = 'paid' } = overrides
  const allItemIds = [ITEM_ID, SPLIT_ITEM_ID_B, SPLIT_ITEM_ID_C].slice(0, itemCount)
  return {
    siteId: SITE_ID,
    status,
    operationalStatus,
    from: new Date('2026-06-21T00:00:00.000Z'),
    to: new Date('2026-06-21T23:59:59.999Z'),
    checkedInAt: new Date('2026-06-21T09:00:00.000Z'),
    guestName: 'Test Party',
    userId: OWNER_ID,
    employeeId: 'emp-1',
    items: allItemIds.map(id => ({ id, price: 10 })),
    site: { type: siteType, price: 10 },
  }
}

describe('splitWalkInSeat (machine-delegating)', () => {
  // Seat/amount/till partitioning + lineage are machine effects (split.subset)
  // — tested in @repo/data and the matrix. The action contract: delegate for
  // the tapped seat, surface the new reservation id, map rejections.
  it('delegates to split.subset for the tapped seat and returns the new reservation id', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)

    const res = await splitWalkInSeat(SITE_ID, RES_ID, ITEM_ID)
    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('new-res-id')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'split.subset', { itemIds: [ITEM_ID] })
  })

  it('maps a machine rejection (single-seat, online kinds, foreign item) to an error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'online', pay: 'complete', occ: 'present', released: false },
      event: 'split.subset',
      reason: 'no matching transition (must-reject cell)',
    } as any)

    const res = await splitWalkInSeat(SITE_ID, RES_ID, ITEM_ID)
    expect(res.status).toBe('error')
  })

  it('rejects a reservation from another site without invoking the machine', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: 'other-site' } as any)

    const res = await splitWalkInSeat(SITE_ID, RES_ID, ITEM_ID)
    expect(res.status).toBe('error')
    expect(mockApply).not.toHaveBeenCalled()
  })
})

describe('findReservations', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await findReservations(SITE_ID)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.findMany)).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await findReservations(SITE_ID)
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.reservation.findMany)).not.toHaveBeenCalled()
  })

  it('no query → today arrivals: expected, complete|held, today overlap, scoped to the site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findMany).mockResolvedValueOnce([])

    const res = await findReservations(SITE_ID)
    expect(res.status).toBe('ok')

    const args = vi.mocked(prisma.reservation.findMany).mock.calls[0]![0] as any
    expect(args.where.siteId).toBe(SITE_ID)
    expect(args.where.operationalStatus).toBe('expected')
    expect(args.where.status).toEqual({ in: ['complete', 'held'] })
    // overlap-with-today, no name search
    expect(args.where.from).toBeDefined()
    expect(args.where.to).toBeDefined()
    expect(args.where.OR).toBeUndefined()
    // capped + date-sorted
    expect(args.take).toBeGreaterThan(0)
    expect(args.orderBy).toEqual({ from: 'asc' })
  })

  it('query → name/contact/SEAT/consumer OR search; excludes canceled/refunded + blocks; owner-scoped user match', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findMany).mockResolvedValueOnce([])

    await findReservations(SITE_ID, '  garcia  ') // trims

    const args = vi.mocked(prisma.reservation.findMany).mock.calls[0]![0] as any
    expect(args.where.siteId).toBe(SITE_ID)
    expect(args.where.status).toEqual({ notIn: ['canceled', 'refunded'] })
    // blocks are out-of-service markers, not guests — excluded from results
    expect(args.where.operationalStatus).toEqual({ not: 'blocked' })
    const or = args.where.OR as any[]
    expect(or.find((c) => c.guestName)?.guestName).toEqual({ contains: 'garcia', mode: 'insensitive' })
    expect(or.some((c) => c.guestContact)).toBe(true)
    // seat / bed number search (matches the on-grid seatLabel)
    expect(or.some((c) => c.items?.some?.seatLabel)).toBe(true)
    // user.email / user.name matched ONLY on consumer bookings (userId ≠ owner),
    // so the owner's identity never surfaces their staff-created bookings.
    const emailClause = or.find((c) => Array.isArray(c.AND) && c.AND.some((x: any) => x.user?.email))
    expect(emailClause).toBeTruthy()
    expect(emailClause.AND.some((x: any) => x.userId?.not)).toBe(true)
    const nameClause = or.find((c) => Array.isArray(c.AND) && c.AND.some((x: any) => x.user?.name))
    expect(nameClause.AND.some((x: any) => x.userId?.not)).toBe(true)
  })

  it('maps rows to summaries with partySize, bed numbers, and account email', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findMany).mockResolvedValueOnce([
      {
        id: 'r1', status: 'complete', operationalStatus: 'expected',
        from: new Date('2026-06-20'), to: new Date('2026-06-20'),
        guestName: 'Maria Garcia', guestContact: null, internalNotes: 'VIP', paymentRef: 'tr_x',
        items: [{ id: 'i1', number: 12, seatLabel: null }, { id: 'i2', number: 13, seatLabel: null }],
        user: { email: 'm@x.com' },
      },
    ] as any)

    const res = await findReservations(SITE_ID, 'garcia')
    expect(res.status).toBe('ok')
    const row = (res as any).reservations[0]
    expect(row.partySize).toBe(2)
    expect(row.items.map((i: any) => i.number)).toEqual([12, 13])
    expect(row.userEmail).toBe('m@x.com')
    expect(row.guestName).toBe('Maria Garcia')
  })
})

// ─── reserveItems (grouped walk-in) ────────────────────────────────────────

describe('reserveItems', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await reserveItems(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await reserveItems(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects empty itemIds array', async () => {
    authenticateAsOwner()
    const res = await reserveItems(SITE_ID, [])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no items selected/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('creates ONE reservation connecting ALL selected ids (happy path)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }, { price: null }] as any)

    const res = await reserveItems(SITE_ID, [ITEM_ID, 'item-2', 'item-3'])
    expect(res.status).toBe('ok')

    expect(mockGuard).toHaveBeenCalledTimes(1)
    const call = mockGuard.mock.calls[0][0]
    expect(call.itemIds).toEqual([ITEM_ID, 'item-2', 'item-3'])
    expect(call.siteId).toBe(SITE_ID)
    expect(call.status).toBe('paid-in-cash')
    expect(call.operationalStatus).toBe('walked-in')
    expect(call.checkedInAt).toBeInstanceOf(Date)
    // No extra pair expansion: exactly what was passed
    expect(call.itemIds).toHaveLength(3)
  })

  it('sums paymentAmount across all seats × days from DB prices only (paid site)', async () => {
    authenticateAsOwner()
    // Override site.findUnique: PAID site with a default price of 10
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'paid', price: 10 } as any)
    // Two items: one has its own price (15), the other falls back to site price (10)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([
      { price: 15 },
      { price: null },
    ] as any)

    // today-only (1 day): sum = 15 + 10 = 25
    await reserveItems(SITE_ID, [ITEM_ID, 'item-2'])

    const call = mockGuard.mock.calls[0][0]
    expect(call.paymentAmount).toBe(25)
  })

  it('paymentAmount is 0 for a free site regardless of item prices', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: 20 } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: 20 }, { price: 20 }] as any)

    await reserveItems(SITE_ID, [ITEM_ID, 'item-2'])

    const call = mockGuard.mock.calls[0][0]
    expect(call.paymentAmount).toBe(0)
  })

  it('sums across multiple days when `until` extends the stay', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'paid', price: 10 } as any)
    // 2 seats, each € 10/day, 3 days → 60
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: 10 }, { price: 10 }] as any)

    const until = dayjs().add(2, 'day').format('YYYY-MM-DD')
    await reserveItems(SITE_ID, [ITEM_ID, 'item-2'], undefined, undefined, undefined, until)

    const call = mockGuard.mock.calls[0][0]
    expect(call.paymentAmount).toBe(60)
  })

  it('returns error when guard returns a conflict — creates nothing', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await reserveItems(SITE_ID, [ITEM_ID, 'item-2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already reserved/i)
    // Guard was called once; no direct prisma.reservation.create
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })

  it('passes guestName and internalNotes (truncated) to guard', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([] as any)

    await reserveItems(SITE_ID, [ITEM_ID], 'A'.repeat(300), 'B'.repeat(600))

    const call = mockGuard.mock.calls[0][0]
    expect(call.guestName).toHaveLength(200)
    expect(call.internalNotes).toHaveLength(500)
  })

  it('rejects an invalid `until` date', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)

    const res = await reserveItems(SITE_ID, [ITEM_ID], undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects an `until` date in the past', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)

    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await reserveItems(SITE_ID, [ITEM_ID], undefined, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects a range longer than 90 days', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)

    const far = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await reserveItems(SITE_ID, [ITEM_ID], undefined, undefined, undefined, far)
    expect(res.status).toBe('error')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('records ONE TillEntry and returns reservationId when recordCashSettlement=true on a paid site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID, type: 'paid', price: 10,
      timeZone: null, locationLat: null, locationLng: null,
    } as any)
    // Two seats: item price 15, item price null → falls back to site price 10; sum = 25
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: 15 }, { price: null }] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-bulk-cash' })

    const res = await reserveItems(SITE_ID, [ITEM_ID, 'item-2'], undefined, undefined, undefined, undefined, undefined, true)

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-bulk-cash')

    const mockRecord = vi.mocked(recordSettlement)
    expect(mockRecord).toHaveBeenCalledOnce()
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        siteId: SITE_ID,
        reservationId: 'r-bulk-cash',
        amount: 25,
      }),
    )
  })

  it('does NOT record a TillEntry when recordCashSettlement=false (card/QR path)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID, type: 'paid', price: 20,
      timeZone: null, locationLat: null, locationLng: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-bulk-card' })

    const res = await reserveItems(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, undefined, false)

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-bulk-card')
    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('does NOT record a TillEntry on a free site even when recordCashSettlement=true', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID, type: 'free', price: null,
      timeZone: null, locationLat: null, locationLng: null,
    } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-free-bulk' })

    const res = await reserveItems(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, undefined, true)

    expect(res.status).toBe('ok')
    expect(vi.mocked(recordSettlement)).not.toHaveBeenCalled()
  })

  it('returns reservationId from the guard in the ok response (default no-cash path)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID, type: 'free', price: null } as any)
    vi.mocked(prisma.inventoryItem.findMany).mockResolvedValue([{ price: null }] as any)
    mockGuard.mockResolvedValueOnce({ outcome: 'created', reservationId: 'r-bulk-id' })

    const res = await reserveItems(SITE_ID, [ITEM_ID])

    expect(res.status).toBe('ok')
    expect((res as any).reservationId).toBe('r-bulk-id')
  })
})

// ─── holdBeds (grouped hold) ────────────────────────────────────────────────

describe('holdBeds', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await holdBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await holdBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects empty itemIds array', async () => {
    authenticateAsOwner()
    const res = await holdBeds(SITE_ID, [])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no items selected/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('creates ONE held reservation over ALL selected ids', async () => {
    authenticateAsOwner()

    const res = await holdBeds(SITE_ID, [ITEM_ID, 'item-2', 'item-3'])
    expect(res.status).toBe('ok')

    expect(mockGuard).toHaveBeenCalledTimes(1)
    const call = mockGuard.mock.calls[0][0]
    expect(call.itemIds).toEqual([ITEM_ID, 'item-2', 'item-3'])
    expect(call.siteId).toBe(SITE_ID)
    expect(call.status).toBe('held')
    expect(call.operationalStatus).toBe('expected')
    // Hold has no checkedInAt
    expect(call.checkedInAt).toBeUndefined()
  })

  it('paymentAmount is always 0 (hold — no cash taken)', async () => {
    authenticateAsOwner()

    await holdBeds(SITE_ID, [ITEM_ID, 'item-2'])

    const call = mockGuard.mock.calls[0][0]
    expect(call.paymentAmount).toBe(0)
  })

  it('passes guestName and notes (truncated) to guard', async () => {
    authenticateAsOwner()

    await holdBeds(SITE_ID, [ITEM_ID], undefined, 'A'.repeat(300), 'B'.repeat(600))

    const call = mockGuard.mock.calls[0][0]
    expect(call.guestName).toHaveLength(200)
    expect(call.internalNotes).toHaveLength(500)
  })

  it('returns error when guard detects a conflict', async () => {
    authenticateAsOwner()
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await holdBeds(SITE_ID, [ITEM_ID, 'item-2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })
})

// ─── holdBeds — multi-day until param ───────────────────────────────────────

describe('holdBeds — multi-day until param', () => {
  it('falls back to today-only when until is not provided', async () => {
    authenticateAsOwner()

    await holdBeds(SITE_ID, [ITEM_ID])

    const { end: expectedTo } = siteDayBounds({}) // Madrid fallback
    const call = mockGuard.mock.calls[0][0]
    expect((call.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('extends `to` to the end of the given until date', async () => {
    authenticateAsOwner()
    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')

    const res = await holdBeds(SITE_ID, [ITEM_ID, 'item-2'], undefined, undefined, undefined, undefined, until)
    expect(res.status).toBe('ok')

    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const call = mockGuard.mock.calls[0][0]
    expect((call.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('rejects an invalid until date', async () => {
    authenticateAsOwner()
    const res = await holdBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/invalid date/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until in the past', async () => {
    authenticateAsOwner()
    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await holdBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/past/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until more than 90 days out', async () => {
    authenticateAsOwner()
    const far = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await holdBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, far)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/90 days/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── collectRentalPayment / getRentalCollectStatus / cancelRentalCollection ──

const BOOKING_ID = 'rb-1'
const mockStartCollect = vi.mocked(startRentalCollect)
const mockReverifyGroup = vi.mocked(reverifyCollectingRentalGroup)
const mockAbandonCollect = vi.mocked(abandonRentalCollect)

function startOk(overrides: Record<string, any> = {}) {
  return {
    status: 'ok' as const,
    amount: 30,
    guestServiceFee: 0,
    guestTotal: 30,
    bookingId: BOOKING_ID,
    paymentRef: 'tr_rental_test',
    provider: 'mollie' as const,
    checkoutUrl: 'https://checkout.test/pay',
    ...overrides,
  }
}

describe('collectRentalPayment', () => {
  it('rejects an empty booking list without calling the data layer', async () => {
    authenticateAsOwner()
    const res = await collectRentalPayment(SITE_ID, [])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no rental bookings/i)
    expect(mockStartCollect).not.toHaveBeenCalled()
  })

  it('delegates to startRentalCollect with the site, ids and app URLs, and maps the ok result', async () => {
    process.env.CONSUMER_APP_URL = 'https://app.test'
    authenticateAsOwner()
    mockStartCollect.mockResolvedValueOnce(startOk({ guestServiceFee: 0.49, guestTotal: 30.49 }))

    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID, 'rb-2'])

    expect(res).toEqual({
      status: 'ok',
      amount: 30,
      guestServiceFee: 0.49,
      guestTotal: 30.49,
      checkoutUrl: 'https://checkout.test/pay',
      bookingId: BOOKING_ID,
    })
    const input = mockStartCollect.mock.calls[0][0]
    expect(input.siteId).toBe(SITE_ID)
    expect(input.bookingIds).toEqual([BOOKING_ID, 'rb-2'])
    expect(input.consumerAppUrl).toBe('https://app.test')
    expect(input.webhookUrl).toBe('https://app.test/api/webhooks/mollie')
    // The redirect is built from the anonId the data layer mints, and polls the primary booking.
    const redirect = input.buildRedirectUrl!('anon-123')
    expect(redirect).toContain('https://app.test/payment/complete/rental')
    expect(redirect).toContain(`rentalBookingId=${BOOKING_ID}`)
    expect(redirect).toContain('anonId=anon-123')
    // Sanity: the action no longer hand-rolls the payable writes.
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
  })

  it('works unchanged for a Stripe venue (no Mollie assumption in the result)', async () => {
    process.env.CONSUMER_APP_URL = 'https://app.test'
    authenticateAsOwner()
    mockStartCollect.mockResolvedValueOnce(
      startOk({ provider: 'stripe', paymentRef: 'stripe_cs_abc', checkoutUrl: 'https://checkout.stripe.test/c/pay/cs_abc' }),
    )
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(res.status).toBe('ok')
    expect((res as any).checkoutUrl).toBe('https://checkout.stripe.test/c/pay/cs_abc')
  })

  it('omits the guest fee fields when there is no fee', async () => {
    process.env.CONSUMER_APP_URL = 'https://app.test'
    authenticateAsOwner()
    mockStartCollect.mockResolvedValueOnce(startOk())
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(res).not.toHaveProperty('guestServiceFee')
    expect(res).not.toHaveProperty('guestTotal')
  })

  it('without CONSUMER_APP_URL passes no redirect builder (the data layer reports not_configured)', async () => {
    delete process.env.CONSUMER_APP_URL
    authenticateAsOwner()
    mockStartCollect.mockResolvedValueOnce({
      status: 'error', reason: 'not_configured', error: 'Online payments are not configured (CONSUMER_APP_URL)',
    })
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(mockStartCollect.mock.calls[0][0].buildRedirectUrl).toBeUndefined()
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('CONSUMER_APP_URL')
  })

  it.each(['not_found', 'wrong_site', 'bad_state', 'invalid_amount', 'failed'] as const)(
    'surfaces the data-layer error text for reason %s',
    async (reason) => {
      process.env.CONSUMER_APP_URL = 'https://app.test'
      authenticateAsOwner()
      mockStartCollect.mockResolvedValueOnce({ status: 'error', reason, error: `boom ${reason}` })
      const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
      expect(res).toEqual({ status: 'error', errors: [`boom ${reason}`] })
    },
  )

  it('maps in_progress to a clear "already in progress" error and touches nothing else', async () => {
    process.env.CONSUMER_APP_URL = 'https://app.test'
    authenticateAsOwner()
    mockStartCollect.mockResolvedValueOnce({ status: 'error', reason: 'in_progress', error: 'x' })
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already in progress/i)
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.rentalBooking.update)).not.toHaveBeenCalled()
  })

  // NOTE: `DEMO_MODE` is captured at module load, so the demo branch (data.demo -> `demo: true`)
  // is covered by @repo/data's own collect tests rather than toggled here.

  it('rejects unauthenticated caller', async () => {
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(res.status).toBe('error')
    expect(mockStartCollect).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await collectRentalPayment(SITE_ID, [BOOKING_ID])
    expect(res.status).toBe('error')
    expect(mockStartCollect).not.toHaveBeenCalled()
  })
})

describe('getRentalCollectStatus', () => {
  it('reports complete without re-verifying when booking is already complete', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, status: 'complete', paymentRef: 'tr_x',
    } as any)
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('complete')
    expect(mockReverifyGroup).not.toHaveBeenCalled()
  })

  it('re-verifies a processing payment against the booking\'s ref and reports complete', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, status: 'processing', paymentRef: 'stripe_cs_x',
    } as any)
    mockReverifyGroup.mockResolvedValueOnce('complete')
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect(mockReverifyGroup).toHaveBeenCalledWith(BOOKING_ID, 'stripe_cs_x')
    expect((res as any).paymentStatus).toBe('complete')
  })

  it('reports failed when the data layer reverted the group to cash (no local revert)', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, status: 'processing', paymentRef: 'tr_shared_ref',
    } as any)
    mockReverifyGroup.mockResolvedValueOnce('reverted')
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('failed')
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
  })

  it('on "changed" reports what the booking is now', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique)
      .mockResolvedValueOnce({ siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x' } as any)
      .mockResolvedValueOnce({ status: 'paid-in-cash', paymentRef: null } as any)
    mockReverifyGroup.mockResolvedValueOnce('changed')
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('cash')
  })

  it('reports cash for a plain cash walk-in booking', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, status: 'paid-in-cash', paymentRef: null,
    } as any)
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('cash')
    expect(mockReverifyGroup).not.toHaveBeenCalled()
  })

  it('reports processing while payment is still in flight', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x',
    } as any)
    mockReverifyGroup.mockResolvedValueOnce('pending')
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('processing')
  })

  it('rejects a booking of another site', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({
      siteId: 'other', status: 'processing', paymentRef: 'tr_x',
    } as any)
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(mockReverifyGroup).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await getRentalCollectStatus(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
  })
})

describe('cancelRentalCollection', () => {
  it('delegates to abandonRentalCollect and returns its paymentStatus', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: SITE_ID } as any)
    mockAbandonCollect.mockResolvedValueOnce({ status: 'ok', paymentStatus: 'cash' })
    const res = await cancelRentalCollection(SITE_ID, BOOKING_ID)
    expect(mockAbandonCollect).toHaveBeenCalledWith(BOOKING_ID)
    expect(res).toEqual({ status: 'ok', paymentStatus: 'cash' })
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
  })

  it('returns complete when the payment actually went through', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: SITE_ID } as any)
    mockAbandonCollect.mockResolvedValueOnce({ status: 'ok', paymentStatus: 'complete' })
    const res = await cancelRentalCollection(SITE_ID, BOOKING_ID)
    expect((res as any).paymentStatus).toBe('complete')
  })

  it('maps a data-layer error to { errors }', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: SITE_ID } as any)
    mockAbandonCollect.mockResolvedValueOnce({ status: 'error', error: 'Rental booking not found' })
    expect(await cancelRentalCollection(SITE_ID, BOOKING_ID)).toEqual({
      status: 'error', errors: ['Rental booking not found'],
    })
  })

  it('refuses a booking of another site before abandoning anything', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: 'other-site' } as any)
    const res = await cancelRentalCollection(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(mockAbandonCollect).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    const res = await cancelRentalCollection(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(mockAbandonCollect).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await cancelRentalCollection(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(mockAbandonCollect).not.toHaveBeenCalled()
  })
})

// ─── refundRentalBooking / getRentalRefundQuote ─────────────────────────────

describe('refundRentalBooking', () => {
  const mockRefund = vi.mocked(refundPaymentFull)

  function asOwnerWithPartnerAccount() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      user: { partnerAccount: { userId: 'pa-1' } },
    } as any)
  }
  function booking(overrides: Record<string, any> = {}) {
    return { siteId: SITE_ID, status: 'complete', paymentRef: 'tr_abc123', ...overrides }
  }

  it.each([
    ['mollie', 'tr_abc123'],
    ['stripe', 'stripe_cs_abc123'],
    ['demo', 'pi_demo_1700000000'],
  ])('refunds a %s-paid rental in full, then moves the whole payment group to refunded', async (_k, ref) => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ paymentRef: ref }) as any)
    vi.mocked(prisma.rentalBooking.updateMany).mockResolvedValueOnce({ count: 2 } as any)

    const res = await refundRentalBooking(SITE_ID, BOOKING_ID)

    expect(res).toEqual({ status: 'ok', refundedBookings: 2 })
    expect(mockRefund).toHaveBeenCalledWith(ref, 'pa-1')
    // Group keyed on the shared ref + site (never just the one booking id), complete rows only.
    const upd = vi.mocked(prisma.rentalBooking.updateMany).mock.calls[0]![0] as any
    expect(upd.where).toEqual({ siteId: SITE_ID, paymentRef: ref, status: 'complete' })
    expect(upd.data).toEqual({ status: 'refunded' })
    // Provider first, status second.
    expect(mockRefund.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prisma.rentalBooking.updateMany).mock.invocationCallOrder[0],
    )
  })

  it('refunds regardless of pickup / return state (staff discretion)', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(
      booking({ operationalStatus: 'picked-up' }) as any,
    )
    vi.mocked(prisma.rentalBooking.updateMany).mockResolvedValueOnce({ count: 1 } as any)
    expect((await refundRentalBooking(SITE_ID, BOOKING_ID)).status).toBe('ok')
  })

  it.each(['refunded', 'canceled'])('is an idempotent ok for a %s rental (no provider call)', async (status) => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ status }) as any)
    expect(await refundRentalBooking(SITE_ID, BOOKING_ID)).toEqual({ status: 'ok' })
    expect(mockRefund).not.toHaveBeenCalled()
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
  })

  it('returns the provider error and leaves every row untouched', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking() as any)
    mockRefund.mockResolvedValueOnce({ status: 'error', error: 'Mollie refund failed (422)' })
    const res = await refundRentalBooking(SITE_ID, BOOKING_ID)
    expect(res).toEqual({ status: 'error', errors: ['Mollie refund failed (422)'], needsReconnect: false })
    expect(vi.mocked(prisma.rentalBooking.updateMany)).not.toHaveBeenCalled()
  })

  it.each([
    ['tr_abc123', true],
    ['stripe_cs_abc123', false],
  ])('a permission failure on %s sets needsReconnect=%s', async (ref, expected) => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ paymentRef: ref }) as any)
    mockRefund.mockResolvedValueOnce({ status: 'error', error: 'permission', needsReconnect: true })
    const res = await refundRentalBooking(SITE_ID, BOOKING_ID)
    expect((res as { needsReconnect?: boolean }).needsReconnect).toBe(expected)
  })

  it('recovers when the status write failed after a successful refund: pressing again completes it', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValue(booking() as any)
    vi.mocked(prisma.rentalBooking.updateMany).mockRejectedValueOnce(new Error('db down'))
    await expect(refundRentalBooking(SITE_ID, BOOKING_ID)).rejects.toThrow('db down')
    // Second press: the provider says "already refunded" (refundPaymentFull -> ok) and the write lands.
    mockRefund.mockResolvedValueOnce({ status: 'ok', alreadyRefunded: true })
    vi.mocked(prisma.rentalBooking.updateMany).mockResolvedValueOnce({ count: 1 } as any)
    expect(await refundRentalBooking(SITE_ID, BOOKING_ID)).toMatchObject({ status: 'ok' })
  })

  it('refuses a cash walk-in (no provider money)', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(
      booking({ status: 'paid-in-cash', paymentRef: null }) as any,
    )
    const res = await refundRentalBooking(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/only a paid rental/i)
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('refuses a complete booking that has no payment ref', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ paymentRef: null }) as any)
    expect((await refundRentalBooking(SITE_ID, BOOKING_ID)).status).toBe('error')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('refuses a processing collection and says to cancel it first', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ status: 'processing' }) as any)
    const res = await refundRentalBooking(SITE_ID, BOOKING_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/cancel the collection/i)
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('refuses a booking of another site', async () => {
    asOwnerWithPartnerAccount()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce(booking({ siteId: 'other-site' }) as any)
    expect((await refundRentalBooking(SITE_ID, BOOKING_ID)).status).toBe('error')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated caller', async () => {
    expect((await refundRentalBooking(SITE_ID, BOOKING_ID)).status).toBe('error')
    expect(mockRefund).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    expect((await refundRentalBooking(SITE_ID, BOOKING_ID)).status).toBe('error')
    expect(mockRefund).not.toHaveBeenCalled()
  })
})

describe('getRentalRefundQuote', () => {
  it('quotes venue amount + fee + total and the item count of the whole payment group', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: SITE_ID, status: 'complete', paymentRef: 'tr_x' } as any)
    vi.mocked(prisma.rentalBooking.findMany).mockResolvedValueOnce([
      { paymentAmount: 10, guestServiceFee: 0.49 },
      { paymentAmount: 20, guestServiceFee: null },
    ] as any)
    const res = await getRentalRefundQuote(SITE_ID, BOOKING_ID)
    expect(res).toEqual({ status: 'ok', amount: 30, guestServiceFee: 0.49, guestTotal: 30.49, itemCount: 2 })
    expect((vi.mocked(prisma.rentalBooking.findMany).mock.calls[0]![0] as any).where).toEqual({ siteId: SITE_ID, paymentRef: 'tr_x' })
  })

  it('refuses an unpaid booking and another site\'s booking', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: SITE_ID, status: 'paid-in-cash', paymentRef: null } as any)
    expect((await getRentalRefundQuote(SITE_ID, BOOKING_ID)).status).toBe('error')
    vi.mocked(prisma.rentalBooking.findUnique).mockResolvedValueOnce({ siteId: 'other', status: 'complete', paymentRef: 'tr_x' } as any)
    expect((await getRentalRefundQuote(SITE_ID, BOOKING_ID)).status).toBe('error')
  })

  it('rejects unauthenticated caller', async () => {
    expect((await getRentalRefundQuote(SITE_ID, BOOKING_ID)).status).toBe('error')
  })
})

// ─── Collect rollback: action contracts (founder 2026-12-17) ─────────────────

describe('collect rollback — action results', () => {
  const rollback = vi.mocked(rollbackCollectWalkIn)
  beforeEach(() => { process.env.CONSUMER_APP_URL = 'https://consumer.example' })

  describe('collectReservationPayment', () => {
    it('a start that failed AND rolled the seating back -> error + rolledBack:true + the "didn\'t go through" message', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'effect-failed', effect: 'mollieCreate', event: 'collect.start', error: 'No Mollie', rolledBack: 'deleted' } as any)
      const res: any = await collectReservationPayment(SITE_ID, RES_ID)
      expect(res).toEqual({ status: 'error', errors: ["Payment didn't go through"], rolledBack: true })
    })

    it('a start that failed WITHOUT a rollback keeps the provider error and no rolledBack flag', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'effect-failed', effect: 'mollieCreate', event: 'collect.start', error: 'No Mollie' } as any)
      const res: any = await collectReservationPayment(SITE_ID, RES_ID)
      expect(res).toEqual({ status: 'error', errors: ['No Mollie'] })
    })

    it('an in-flight payment owned by another request is NOT reported as rolled back', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'effect-failed', effect: 'mollieCreate', event: 'collect.start', error: 'busy', inProgress: true } as any)
      expect(await collectReservationPayment(SITE_ID, RES_ID)).not.toHaveProperty('rolledBack')
    })
  })

  describe('getCollectStatus', () => {
    const reverify = vi.mocked(reverifyAndFinalizeReservation)
    const processing = { siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x' }

    it('a failed collect that the machine ROLLED BACK -> ok, failed, rolledBack:true', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue(processing as any)
      reverify.mockResolvedValue({ settled: 'failed' } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'applied', transition: {} as any, state: {} as any, data: { paymentStatus: 'rolled-back', rollback: 'deleted' } } as any)
      expect(await getCollectStatus(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'failed', rolledBack: true })
    })

    it('a legacy (unmarked) failure -> failed WITHOUT rolledBack (still an unsettled walk-in)', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue(processing as any)
      reverify.mockResolvedValue({ settled: 'failed' } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'applied', transition: {} as any, state: {} as any, data: { paymentStatus: 'cash' } } as any)
      expect(await getCollectStatus(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'failed' })
    })

    it('the row no longer exists (normal after a failed collect on a fresh walk-in) -> ok, failed, rolledBack — not "not found"', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue(null)
      expect(await getCollectStatus(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'failed', rolledBack: true })
    })

    it('a row of ANOTHER site answers exactly like a missing one (no existence oracle)', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: 'other-site', status: 'complete', paymentRef: 'tr_x' } as any)
      expect(await getCollectStatus(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'failed', rolledBack: true })
    })

    it('the ownership check still runs FIRST: a non-owner learns nothing', async () => {
      authenticateAsNonOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue(null)
      const res: any = await getCollectStatus(SITE_ID, RES_ID)
      expect(res.status).toBe('error')
      expect(prisma.reservation.findUnique).not.toHaveBeenCalled()
    })

    it('"changed" and the row is gone by now -> rolled back', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique)
        .mockResolvedValueOnce(processing as any)
        .mockResolvedValueOnce(null)
      reverify.mockResolvedValue({ settled: 'failed' } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'rejected', reason: 'stale ref' } as any)
      expect(await getCollectStatus(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'failed', rolledBack: true })
    })
  })

  describe('cancelCollection', () => {
    const marked = { siteId: SITE_ID, status: 'paid-in-cash', paymentRef: null, collectRollback: { v: 1, mode: 'delete' } }

    it.each([
      [{ status: 'rolled-back', rollback: 'deleted' }, 'rolled-back'],
      [{ status: 'rolled-back', rollback: 'restored' }, 'rolled-back'],
      [{ status: 'gone' }, 'rolled-back'],
      [{ status: 'confirmed' }, 'complete'],
      [{ status: 'processing' }, 'processing'],
      [{ status: 'unsettled' }, 'cash'],
      [{ status: 'not-collectable', reason: 'x' }, 'cash'],
    ])('chooser closed on a marked, never-started walk-in: rollbackCollectWalkIn %j -> %s', async (outcome, expected) => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue(marked as any)
      rollback.mockResolvedValueOnce(outcome as any)
      const res = await cancelCollection(SITE_ID, RES_ID)
      expect(res).toEqual({ status: 'ok', paymentStatus: expected })
      expect(rollback).toHaveBeenCalledWith(RES_ID, { terminalId: undefined })
      expect(mockApply).not.toHaveBeenCalled()
    })

    it('an UNMARKED unsettled walk-in is a plain no-op (cash) — never rolled back', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ ...marked, collectRollback: null } as any)
      expect(await cancelCollection(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'cash' })
      expect(rollback).not.toHaveBeenCalled()
    })

    it('the row is already gone -> idempotent rolled-back (also for another site\'s id: no oracle)', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce(null)
      expect(await cancelCollection(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
      vi.mocked(prisma.reservation.findUnique).mockResolvedValueOnce({ ...marked, siteId: 'other' } as any)
      expect(await cancelCollection(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
      expect(rollback).not.toHaveBeenCalled()
    })

    it('a started collect (processing) that the machine rolled back -> rolled-back', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x', collectRollback: { v: 1, mode: 'delete' } } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'applied', transition: {} as any, state: {} as any, data: { paymentStatus: 'rolled-back', rollback: 'restored' } } as any)
      expect(await cancelCollection(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    })

    it('abandon of a processing row the machine no longer finds -> rolled-back', async () => {
      authenticateAsOwner()
      vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID, status: 'processing', paymentRef: 'tr_x', collectRollback: null } as any)
      mockApply.mockResolvedValueOnce({ outcome: 'not_found' } as any)
      expect(await cancelCollection(SITE_ID, RES_ID)).toEqual({ status: 'ok', paymentStatus: 'rolled-back' })
    })

    it('rejects a non-owner before reading anything', async () => {
      authenticateAsNonOwner()
      expect((await cancelCollection(SITE_ID, RES_ID)).status).toBe('error')
      expect(rollback).not.toHaveBeenCalled()
    })
  })
})

// ─── holdBed — multi-day until param ────────────────────────────────────────

describe('holdBed — multi-day until param', () => {
  it('saves the multi-day period when until is provided', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)
    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')

    const res = await holdBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, until)
    expect(res.status).toBe('ok')

    const { start: expectedFrom } = siteDayBounds({}) // Madrid fallback
    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.from as Date).getTime()).toBe(expectedFrom.getTime())
    // to should be venue-local end of the until day, not server-tz end-of-today
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('falls back to today-only when until is not provided', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.inventoryItem.findUnique).mockResolvedValue(null)

    await holdBed(SITE_ID, ITEM_ID, undefined, false)

    const { end: expectedTo } = siteDayBounds({}) // Madrid fallback
    const guardCall = mockGuard.mock.calls[0][0]
    expect((guardCall.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('rejects an invalid until date', async () => {
    authenticateAsOwner()
    const res = await holdBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/invalid date/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until in the past', async () => {
    authenticateAsOwner()
    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await holdBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/past/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until more than 90 days out', async () => {
    authenticateAsOwner()
    const far = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await holdBed(SITE_ID, ITEM_ID, undefined, false, undefined, undefined, undefined, far)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/90 days/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── resumeWalkIn ────────────────────────────────────────────────────────────

describe('resumeWalkIn (machine-delegating)', () => {
  it('delegates to staff.resume', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    const res = await resumeWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.resume')
  })

  it('maps a machine rejection to a Cannot-resume error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'walkin', pay: 'settled', occ: 'present', released: false },
      event: 'staff.resume',
      reason: 'no matching transition (must-reject cell)',
    } as any)
    const res = await resumeWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toContain('Cannot resume walk-in')
  })
})

// ─── undoDepartWalkIn (track 018 P4 slice 2 — new capability) ────────────────

describe('undoDepartWalkIn (machine-delegating)', () => {
  it('delegates to staff.resume.undoDepart', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    const res = await undoDepartWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('ok')
    expect(mockApply).toHaveBeenCalledWith(RES_ID, 'staff.resume.undoDepart')
  })

  it('surfaces a conflict as seat-already-re-let', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({ outcome: 'conflict' } as any)
    const res = await undoDepartWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already re-let/i)
  })

  it('maps a machine rejection (not same civil day) to a same-day-only error', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: SITE_ID } as any)
    mockApply.mockResolvedValueOnce({
      outcome: 'rejected',
      state: { kind: 'walkin', pay: 'settled', occ: 'departed', released: false },
      event: 'staff.resume.undoDepart',
      reason: 'no matching transition (must-reject cell)',
    } as any)
    const res = await undoDepartWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/same day/i)
  })

  it('rejects a reservation from another site without invoking the machine', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({ siteId: 'other-site' } as any)
    const res = await undoDepartWalkIn(SITE_ID, RES_ID)
    expect(res.status).toBe('error')
    expect(mockApply).not.toHaveBeenCalled()
  })
})

// ─── blockBeds: grouped block ────────────────────────────────────────────────

describe('blockBeds', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await blockBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await blockBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects empty itemIds array', async () => {
    authenticateAsOwner()
    const res = await blockBeds(SITE_ID, [])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no items selected/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('creates ONE blocked reservation over ALL selected ids', async () => {
    authenticateAsOwner()

    const res = await blockBeds(SITE_ID, [ITEM_ID, 'item-2', 'item-3'])
    expect(res.status).toBe('ok')

    expect(mockGuard).toHaveBeenCalledTimes(1)
    const call = mockGuard.mock.calls[0][0]
    expect(call.itemIds).toEqual([ITEM_ID, 'item-2', 'item-3'])
    expect(call.siteId).toBe(SITE_ID)
    expect(call.status).toBe('paid-in-cash')
    expect(call.operationalStatus).toBe('blocked')
  })

  it('uses the sticky OUT_OF_SERVICE_TO far-future sentinel', async () => {
    authenticateAsOwner()

    await blockBeds(SITE_ID, [ITEM_ID, 'item-2'])

    const call = mockGuard.mock.calls[0][0]
    // The sticky block must survive the day rollover — `to` must be well into the future
    const fiveYearsFromNow = new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000)
    expect(call.to.getTime()).toBeGreaterThan(fiveYearsFromNow.getTime())
  })

  it('passes notes (truncated to 500) to guard', async () => {
    authenticateAsOwner()

    await blockBeds(SITE_ID, [ITEM_ID], 'N'.repeat(600))

    const call = mockGuard.mock.calls[0][0]
    expect(call.internalNotes).toHaveLength(500)
  })

  it('returns error when guard detects a conflict', async () => {
    authenticateAsOwner()
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await blockBeds(SITE_ID, [ITEM_ID, 'item-2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })
})

// ─── compBeds: grouped comp ──────────────────────────────────────────────────

describe('compBeds', () => {
  it('rejects unauthenticated caller', async () => {
    const res = await compBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authenticated')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await compBeds(SITE_ID, [ITEM_ID])
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Not authorized')
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects empty itemIds array', async () => {
    authenticateAsOwner()
    const res = await compBeds(SITE_ID, [])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/no items selected/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('creates ONE comp reservation over ALL selected ids', async () => {
    authenticateAsOwner()

    const res = await compBeds(SITE_ID, [ITEM_ID, 'item-2', 'item-3'])
    expect(res.status).toBe('ok')

    expect(mockGuard).toHaveBeenCalledTimes(1)
    const call = mockGuard.mock.calls[0][0]
    expect(call.itemIds).toEqual([ITEM_ID, 'item-2', 'item-3'])
    expect(call.siteId).toBe(SITE_ID)
    expect(call.status).toBe('paid-in-cash')
    expect(call.operationalStatus).toBe('comp')
  })

  it('sets isComp=true and paymentAmount=0', async () => {
    authenticateAsOwner()

    await compBeds(SITE_ID, [ITEM_ID, 'item-2'])

    const call = mockGuard.mock.calls[0][0]
    expect(call.isComp).toBe(true)
    expect(call.paymentAmount).toBe(0)
  })

  it('uses today-only window (to = venue-local end of today, not sticky sentinel)', async () => {
    authenticateAsOwner()

    await compBeds(SITE_ID, [ITEM_ID])

    const call = mockGuard.mock.calls[0][0]
    // `to` must be the venue-local end-of-today (Madrid fallback from mock with no tz fields).
    const { end: expectedTo } = siteDayBounds({})
    expect(call.to.getTime()).toBe(expectedTo.getTime())
    // Confirm it is NOT the sticky far-future sentinel used for blocks
    expect(call.to.getFullYear()).toBeLessThan(2999)
  })

  it('passes guestName (truncated) and notes (truncated) to guard', async () => {
    authenticateAsOwner()

    await compBeds(SITE_ID, [ITEM_ID], undefined, 'G'.repeat(300), 'N'.repeat(600))

    const call = mockGuard.mock.calls[0][0]
    expect(call.guestName).toHaveLength(200)
    expect(call.internalNotes).toHaveLength(500)
  })

  it('returns error when guard detects a conflict', async () => {
    authenticateAsOwner()
    mockGuard.mockResolvedValueOnce({ outcome: 'conflict', conflictingReservationId: 'existing' })

    const res = await compBeds(SITE_ID, [ITEM_ID, 'item-2'])
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/already occupied or blocked/i)
    expect(vi.mocked(prisma.reservation.create)).not.toHaveBeenCalled()
  })
})

// ─── compBeds — multi-day until param ───────────────────────────────────────

describe('compBeds — multi-day until param', () => {
  it('falls back to today-only when until is not provided', async () => {
    authenticateAsOwner()

    await compBeds(SITE_ID, [ITEM_ID])

    const { end: expectedTo } = siteDayBounds({}) // Madrid fallback
    const call = mockGuard.mock.calls[0][0]
    expect((call.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('extends `to` to the end of the given until date', async () => {
    authenticateAsOwner()
    const until = dayjs().add(3, 'day').format('YYYY-MM-DD')

    const res = await compBeds(SITE_ID, [ITEM_ID, 'item-2'], undefined, undefined, undefined, undefined, until)
    expect(res.status).toBe('ok')

    const expectedTo = siteDayBounds({}, new Date(until + 'T12:00:00.000Z')).end
    const call = mockGuard.mock.calls[0][0]
    expect((call.to as Date).getTime()).toBe(expectedTo.getTime())
  })

  it('rejects an invalid until date', async () => {
    authenticateAsOwner()
    const res = await compBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, 'not-a-date')
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/invalid date/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until in the past', async () => {
    authenticateAsOwner()
    const past = dayjs().subtract(1, 'day').format('YYYY-MM-DD')
    const res = await compBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, past)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/past/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })

  it('rejects until more than 90 days out', async () => {
    authenticateAsOwner()
    const far = dayjs().add(91, 'day').format('YYYY-MM-DD')
    const res = await compBeds(SITE_ID, [ITEM_ID], undefined, undefined, undefined, undefined, far)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/90 days/i)
    expect(mockGuard).not.toHaveBeenCalled()
  })
})

// ─── settleReservation ────────────────────────────────────────────────────────

describe('settleReservation', () => {
  function stubCashWalkIn(operationalStatus = 'walked-in') {
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'paid-in-cash',
      operationalStatus,
    } as any)
  }

  it('rejects unauthenticated request', async () => {
    const res = await settleReservation(SITE_ID, RES_ID, 10)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not authenticated/i)
  })

  it('rejects non-owner', async () => {
    authenticateAsNonOwner()
    const res = await settleReservation(SITE_ID, RES_ID, 10)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/not authorized/i)
  })

  it('rejects amount <= 0', async () => {
    authenticateAsOwner()
    stubCashWalkIn()
    const res = await settleReservation(SITE_ID, RES_ID, 0)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/positive number/i)
  })

  it('rejects negative amount', async () => {
    authenticateAsOwner()
    stubCashWalkIn()
    const res = await settleReservation(SITE_ID, RES_ID, -5)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/positive number/i)
  })

  it('rejects amount > 100000', async () => {
    authenticateAsOwner()
    stubCashWalkIn()
    const res = await settleReservation(SITE_ID, RES_ID, 100001)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/positive number/i)
  })

  it('rejects non-cash-walk-in reservation', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'complete',
      operationalStatus: 'walked-in',
    } as any)
    const res = await settleReservation(SITE_ID, RES_ID, 25)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/cash walk-in/i)
  })

  it('rejects cash walk-in in a non-occupiable state', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.reservation.findUnique).mockResolvedValue({
      siteId: SITE_ID,
      status: 'paid-in-cash',
      operationalStatus: 'departed',
    } as any)
    const res = await settleReservation(SITE_ID, RES_ID, 25)
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/cannot settle/i)
  })

  it('calls recordSettlement with correct args for a walked-in reservation', async () => {
    authenticateAsOwner()
    stubCashWalkIn('walked-in')
    // no employee
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    const mockRecord = vi.mocked(recordSettlement)
    mockRecord.mockResolvedValueOnce({ id: 'te-1', amount: 25, siteId: SITE_ID, reservationId: RES_ID, employeeId: null, settledAt: new Date(), voidedAt: null, createdAt: new Date() })

    const res = await settleReservation(SITE_ID, RES_ID, 25)
    expect(res.status).toBe('ok')
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ siteId: SITE_ID, reservationId: RES_ID, amount: 25 })
    )
  })

  it('also accepts expected operationalStatus (multiday between-day leg)', async () => {
    authenticateAsOwner()
    stubCashWalkIn('expected')
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    const mockRecord = vi.mocked(recordSettlement)
    mockRecord.mockResolvedValueOnce({ id: 'te-2', amount: 30, siteId: SITE_ID, reservationId: RES_ID, employeeId: null, settledAt: new Date(), voidedAt: null, createdAt: new Date() })

    const res = await settleReservation(SITE_ID, RES_ID, 30)
    expect(res.status).toBe('ok')
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ amount: 30 }))
  })

  it('resolves and stamps employeeId when valid', async () => {
    authenticateAsOwner()
    stubCashWalkIn()
    vi.mocked(prisma.employee.findUnique).mockResolvedValue({ accountId: OWNER_ID } as any)
    const mockRecord = vi.mocked(recordSettlement)
    mockRecord.mockResolvedValueOnce({ id: 'te-3', amount: 20, siteId: SITE_ID, reservationId: RES_ID, employeeId: 'emp-1', settledAt: new Date(), voidedAt: null, createdAt: new Date() })

    const res = await settleReservation(SITE_ID, RES_ID, 20, undefined, 'emp-1')
    expect(res.status).toBe('ok')
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({ employeeId: 'emp-1' })
    )
  })

  it('calls processConfirmedReservation with skipCommission=true after settlement', async () => {
    // At the settle point (when cash is actually taken) a PARTNER-only receipt
    // must be issued. skipCommission: true → no PLATFORM invoice; that is
    // reserved for online (Mollie-collected) payments only.
    authenticateAsOwner()
    stubCashWalkIn('walked-in')
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    vi.mocked(recordSettlement).mockResolvedValueOnce({ id: 'te-4', amount: 50, siteId: SITE_ID, reservationId: RES_ID, employeeId: null, settledAt: new Date(), voidedAt: null, createdAt: new Date() })

    const res = await settleReservation(SITE_ID, RES_ID, 50)
    expect(res.status).toBe('ok')
    expect(mockProcessConfirmedReservation).toHaveBeenCalledOnce()
    expect(mockProcessConfirmedReservation).toHaveBeenCalledWith(RES_ID, { skipCommission: true, skipEmail: true })
  })

  it('does NOT fail if processConfirmedReservation throws (non-blocking receipt)', async () => {
    // The till entry + sale are the source of truth. A receipt failure must not
    // roll back or error the cash settlement.
    authenticateAsOwner()
    stubCashWalkIn('walked-in')
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    vi.mocked(recordSettlement).mockResolvedValueOnce({ id: 'te-5', amount: 40, siteId: SITE_ID, reservationId: RES_ID, employeeId: null, settledAt: new Date(), voidedAt: null, createdAt: new Date() })
    mockProcessConfirmedReservation.mockRejectedValueOnce(new Error('invoice service down'))

    const res = await settleReservation(SITE_ID, RES_ID, 40)
    expect(res.status).toBe('ok')
  })
})

// ─── getTillStatus / closeTill (track 016 — day-anchored two-bucket till) ─────

describe('getTillStatus', () => {
  const EMPLOYEE_ID = 'emp-1'

  it('rejects unauthenticated request', async () => {
    const res = await getTillStatus(SITE_ID, EMPLOYEE_ID)
    expect(res.status).toBe('error')
  })

  it('rejects an unknown worker', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.employee.findUnique).mockResolvedValue(null)
    const res = await getTillStatus(SITE_ID, EMPLOYEE_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toContain('Unknown worker')
  })

  it('forwards a site-derived dayStart to getOpenTill and returns the today/carryOver buckets', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.employee.findUnique).mockResolvedValue({ accountId: OWNER_ID } as any)
    const today = { total: 25, count: 1 }
    const carryOver = { total: 15, count: 1, oldestAt: new Date('2026-07-01T08:00:00.000Z') }
    vi.mocked(getOpenTill).mockResolvedValueOnce({ total: 40, count: 2, today, carryOver })

    const res: any = await getTillStatus(SITE_ID, EMPLOYEE_ID)

    expect(res.status).toBe('ok')
    expect(res.total).toBe(40)
    expect(res.count).toBe(2)
    expect(res.today).toEqual(today)
    expect(res.carryOver).toEqual(carryOver)

    expect(getOpenTill).toHaveBeenCalledTimes(1)
    const [calledSiteId, calledEmployeeId, dayStart] = vi.mocked(getOpenTill).mock.calls[0]!
    expect(calledSiteId).toBe(SITE_ID)
    expect(calledEmployeeId).toBe(EMPLOYEE_ID)
    expect(dayStart).toBeInstanceOf(Date)
  })
})

describe('closeTill', () => {
  const EMPLOYEE_ID = 'emp-1'

  it('rejects unauthenticated request', async () => {
    const res = await closeTill(SITE_ID, EMPLOYEE_ID)
    expect(res.status).toBe('error')
  })

  it('delegates to closeEmployeeTill with a site-derived dayStart', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.employee.findUnique).mockResolvedValue({ accountId: OWNER_ID } as any)
    vi.mocked(closeEmployeeTill).mockResolvedValueOnce({
      closed: true,
      totalAmount: 40,
      txnCount: 2,
      carryOverAmount: 15,
      carryOverCount: 1,
      till: {
        total: 40,
        count: 2,
        today: { total: 25, count: 1 },
        carryOver: { total: 15, count: 1, oldestAt: new Date() },
      },
    })

    const res: any = await closeTill(SITE_ID, EMPLOYEE_ID)

    expect(res).toMatchObject({
      status: 'ok',
      total: 40,
      count: 2,
      closed: true,
      carryOverAmount: 15,
      carryOverCount: 1,
    })
    expect(closeEmployeeTill).toHaveBeenCalledTimes(1)
    const [calledSiteId, calledEmployeeId, dayStart] = vi.mocked(closeEmployeeTill).mock.calls[0]!
    expect(calledSiteId).toBe(SITE_ID)
    expect(calledEmployeeId).toBe(EMPLOYEE_ID)
    expect(dayStart).toBeInstanceOf(Date)
    expect(prisma.tillClose.create).not.toHaveBeenCalled()
  })

  it('preserves the zero-balance no-op contract: closed:false, no TillClose snapshot written', async () => {
    authenticateAsOwner()
    vi.mocked(prisma.employee.findUnique).mockResolvedValue({ accountId: OWNER_ID } as any)
    vi.mocked(closeEmployeeTill).mockResolvedValueOnce({
      closed: false,
      totalAmount: 0,
      txnCount: 0,
      carryOverAmount: 0,
      carryOverCount: 0,
      till: {
        total: 0,
        count: 0,
        today: { total: 0, count: 0 },
        carryOver: { total: 0, count: 0, oldestAt: null },
      },
    })

    const res: any = await closeTill(SITE_ID, EMPLOYEE_ID)

    expect(res).toMatchObject({ status: 'ok', total: 0, count: 0, closed: false })
    expect(prisma.tillClose.create).not.toHaveBeenCalled()
  })
})

// ─── closeDay ────────────────────────────────────────────────────────────────

describe('closeDay', () => {
  // Auth-gate helpers (mirrors the admin-token gate used by getOpenTills / getTillDayReport).
  // verifySiteAdmin: token path requires resources: ['admin']; session path requires ownership.

  const OTHER_ID = 'other-user'

  function authenticateAsAdminSession() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 2, totalClosed: 150 })
  }

  function authenticateAsSudoSession() {
    mockAuth.mockResolvedValue({ user: { id: 'sudo-user' } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: true } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 1, totalClosed: 75 })
  }

  function authenticateAsAdminToken() {
    // Token path: securityToken with resources: ['admin'].
    // verifySiteAdmin checks hasSome: ['admin'] — a plain 'all'/'manage_site' token is rejected.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue({
      id: 'admin-token-key',
      userId: OWNER_ID,
      resources: ['admin'],
      expires: new Date(Date.now() + 3_600_000),
    } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 1, totalClosed: 80 })
  }

  // ── Auth gate: reject scenarios ───────────────────────────────────────────

  it('no session and no token → error, no side effects', async () => {
    // Gate must reject before touching tills.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await closeDay(SITE_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
    expect(closeAllOpenTills).not.toHaveBeenCalled()
  })

  it('wrong-owner session → error, no side effects', async () => {
    // Different user who does not own the site.
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)

    const res = await closeDay(SITE_ID)
    expect(res.status).toBe('error')
    expect(closeAllOpenTills).not.toHaveBeenCalled()
  })

  it('plain manage token (no admin resource) → error, no side effects', async () => {
    // verifySiteAdmin rejects resources: ['all'] — only ['admin'] passes the token path.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null) // hasSome:['admin'] returns null for an 'all' token

    const res = await closeDay(SITE_ID, 'plain-manage-token')
    expect(res.status).toBe('error')
    expect(closeAllOpenTills).not.toHaveBeenCalled()
  })

  // ── Auth gate: allow scenarios ────────────────────────────────────────────

  it('admin token → ok, calls closeAllOpenTills (cash-up only, no floor mutation)', async () => {
    authenticateAsAdminToken()

    const res = await closeDay(SITE_ID, 'admin-token-key')
    expect(res.status).toBe('ok')
    expect(closeAllOpenTills).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
    // closeDay is cash-up only — must never touch reservation rows
    expect(prisma.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('owner session → ok (session path through verifySiteAdmin)', async () => {
    authenticateAsAdminSession()

    const res = await closeDay(SITE_ID)
    expect(res.status).toBe('ok')
    expect(closeAllOpenTills).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
    expect(prisma.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('sudo session → ok (bypasses ownership check)', async () => {
    authenticateAsSudoSession()

    const res = await closeDay(SITE_ID)
    expect(res.status).toBe('ok')
    expect(closeAllOpenTills).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
  })

  // ── Happy-path: till summary only ─────────────────────────────────────────

  it('returns closedCount + totalClosed from tills; no departedCount field', async () => {
    authenticateAsAdminSession()
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 3, totalClosed: 210 })

    const res = await closeDay(SITE_ID)
    expect(res).toMatchObject({
      status: 'ok',
      closedCount: 3,
      totalClosed: 210,
    })
    // Must NOT carry a departedCount — that would imply floor mutation happened
    expect((res as any).departedCount).toBeUndefined()
  })

  it('surfaces carryOverClosed from closeAllOpenTills (track 016 — day-anchored close)', async () => {
    authenticateAsAdminSession()
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 2, totalClosed: 130, carryOverClosed: 45 })

    const res = await closeDay(SITE_ID)
    expect(res).toMatchObject({
      status: 'ok',
      closedCount: 2,
      totalClosed: 130,
      carryOverClosed: 45,
    })
  })

  it('passes a site-derived dayStart (venue-local start of today) to closeAllOpenTills', async () => {
    authenticateAsAdminSession()

    await closeDay(SITE_ID)

    expect(closeAllOpenTills).toHaveBeenCalledTimes(1)
    const [calledSiteId, dayStart] = vi.mocked(closeAllOpenTills).mock.calls[0]!
    expect(calledSiteId).toBe(SITE_ID)
    expect(dayStart).toBeInstanceOf(Date)
  })

  // ── Idempotency ───────────────────────────────────────────────────────────

  it('idempotent re-run: zero counts when all tills already closed', async () => {
    // After a successful closeDay all tills are at zero → re-running is a no-op.
    authenticateAsAdminSession()
    vi.mocked(closeAllOpenTills).mockResolvedValue({ closedCount: 0, totalClosed: 0 })

    const res = await closeDay(SITE_ID)
    expect(res).toMatchObject({
      status: 'ok',
      closedCount: 0,
      totalClosed: 0,
    })
  })
})

// ─── getDayShiftItems ─────────────────────────────────────────────────────────

describe('getDayShiftItems', () => {
  // Gate: verifySiteAdmin — same as getOpenTills / getTillDayReport / closeDay.
  // Requires 'admin' in token resources or an owner/sudo session.

  const OTHER_ID = 'other-user'
  const DATE_ISO = '2025-07-01'

  function authenticateAsAdminSession() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      timeZone: null,
      locationLat: null,
      locationLng: null,
    } as any)
  }

  function authenticateAsAdminToken() {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue({
      id: 'admin-token-key',
      userId: OWNER_ID,
      resources: ['admin'],
      expires: new Date(Date.now() + 3_600_000),
    } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({
      userId: OWNER_ID,
      timeZone: null,
      locationLat: null,
      locationLng: null,
    } as any)
  }

  // ── Auth gate: reject ─────────────────────────────────────────────────────

  it('no session, no token → error; does not call getEmployeeShiftItems', async () => {
    // Gate must fire before the DB shift query.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getDayShiftItems(SITE_ID, DATE_ISO)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
    expect(getEmployeeShiftItems).not.toHaveBeenCalled()
  })

  it('wrong-owner session → error; does not call getEmployeeShiftItems', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)

    const res = await getDayShiftItems(SITE_ID, DATE_ISO)
    expect(res.status).toBe('error')
    expect(getEmployeeShiftItems).not.toHaveBeenCalled()
  })

  it('plain manage token (no admin resource) → error; does not call getEmployeeShiftItems', async () => {
    // verifySiteAdmin checks hasSome: ['admin']; plain 'all' token is rejected.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getDayShiftItems(SITE_ID, DATE_ISO, 'plain-manage-token')
    expect(res.status).toBe('error')
    expect(getEmployeeShiftItems).not.toHaveBeenCalled()
  })

  // ── Date validation ───────────────────────────────────────────────────────

  it('bad dateIso (not YYYY-MM-DD) → error; does not call getEmployeeShiftItems', async () => {
    // Auth passes, but invalid date string must be rejected before the DB query.
    authenticateAsAdminSession()

    const res = await getDayShiftItems(SITE_ID, 'not-a-date')
    expect(res.status).toBe('error')
    expect(res.errors?.[0]).toMatch(/YYYY-MM-DD/)
    expect(getEmployeeShiftItems).not.toHaveBeenCalled()
  })

  it('empty dateIso → error', async () => {
    authenticateAsAdminSession()

    const res = await getDayShiftItems(SITE_ID, '')
    expect(res.status).toBe('error')
    expect(getEmployeeShiftItems).not.toHaveBeenCalled()
  })

  // ── Happy path ────────────────────────────────────────────────────────────

  it('admin token + valid date → ok, returns shifts from getEmployeeShiftItems', async () => {
    authenticateAsAdminToken()
    const mockShifts = [
      {
        employeeId: 'emp-1',
        name: 'Alice',
        active: true,
        total: 75,
        count: 3,
        items: [
          {
            reservationId: 'res-1',
            seats: ['A1'],
            amount: 25,
            at: new Date('2025-07-01T10:00:00Z'),
            channel: 'cash' as const,
          },
        ],
      },
    ]
    vi.mocked(getEmployeeShiftItems).mockResolvedValueOnce(mockShifts)

    const res = await getDayShiftItems(SITE_ID, DATE_ISO, 'admin-token-key')
    expect(res.status).toBe('ok')
    expect(res.shifts).toEqual(mockShifts)
    expect(getEmployeeShiftItems).toHaveBeenCalledWith(
      SITE_ID,
      expect.any(Date),
      expect.any(Date),
    )
  })

  it('owner session + valid date → ok, returns shifts', async () => {
    authenticateAsAdminSession()
    vi.mocked(getEmployeeShiftItems).mockResolvedValueOnce([])

    const res = await getDayShiftItems(SITE_ID, DATE_ISO)
    expect(res.status).toBe('ok')
    expect(res.shifts).toEqual([])
  })

  it('day bounds passed to getEmployeeShiftItems span the requested civil day', async () => {
    // Verify from < to and both are Date objects scoping roughly to the right day.
    authenticateAsAdminSession()
    vi.mocked(getEmployeeShiftItems).mockResolvedValueOnce([])

    await getDayShiftItems(SITE_ID, '2025-07-15')

    const [[, from, to]] = vi.mocked(getEmployeeShiftItems).mock.calls
    expect(from).toBeInstanceOf(Date)
    expect(to).toBeInstanceOf(Date)
    expect((from as Date) < (to as Date)).toBe(true)
    // The window must contain noon UTC on the requested day
    const noon = new Date('2025-07-15T12:00:00.000Z')
    expect((from as Date) <= noon && noon <= (to as Date)).toBe(true)
  })
})

// ─── getOpenTillItems ─────────────────────────────────────────────────────────

describe('getOpenTillItems', () => {
  // Gate: verifySiteAdmin — requires 'admin' in token resources, or owner/sudo session.
  // Mirrors getOpenTills gate; calls getOpenTillItemsByEmployee instead.

  const OTHER_ID = 'other-user'

  function authenticateAsAdminSession() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  function authenticateAsSudoSession() {
    mockAuth.mockResolvedValue({ user: { id: 'sudo-user' } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: true } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  function authenticateAsAdminToken() {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue({
      id: 'admin-token-key',
      userId: OWNER_ID,
      resources: ['admin'],
      expires: new Date(Date.now() + 3_600_000),
    } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  // ── Auth gate: reject scenarios ───────────────────────────────────────────

  it('no session and no token → error, getOpenTillItemsByEmployee not called', async () => {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
    expect(getOpenTillItemsByEmployee).not.toHaveBeenCalled()
  })

  it('wrong-owner session → error, getOpenTillItemsByEmployee not called', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('error')
    expect(getOpenTillItemsByEmployee).not.toHaveBeenCalled()
  })

  it('plain manage token (no admin resource) → error, getOpenTillItemsByEmployee not called', async () => {
    // verifySiteAdmin checks hasSome: ['admin'] — a plain 'all'/'manage_site' token is rejected.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getOpenTillItems(SITE_ID, 'plain-manage-token')
    expect(res.status).toBe('error')
    expect(getOpenTillItemsByEmployee).not.toHaveBeenCalled()
  })

  // ── Auth gate: allow scenarios ────────────────────────────────────────────

  it('admin token → ok, calls getOpenTillItemsByEmployee with siteId', async () => {
    authenticateAsAdminToken()
    const mockTills = [
      {
        employeeId: 'emp-1',
        name: 'Ana',
        active: true,
        total: 45,
        count: 2,
        items: [
          { id: 'te-1', kind: 'sunbed', label: 'Hamaca 5-1', amount: 25, at: new Date('2025-07-01T10:00:00Z') },
          { id: 'te-2', kind: 'rental', label: 'Kayak', amount: 20, at: new Date('2025-07-01T11:00:00Z') },
        ],
      },
    ]
    vi.mocked(getOpenTillItemsByEmployee).mockResolvedValueOnce(mockTills as any)

    const res = await getOpenTillItems(SITE_ID, 'admin-token-key')
    expect(res.status).toBe('ok')
    expect(getOpenTillItemsByEmployee).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
    expect(res.tills).toEqual(mockTills)
  })

  it('owner session → ok (session path through verifySiteAdmin)', async () => {
    authenticateAsAdminSession()
    vi.mocked(getOpenTillItemsByEmployee).mockResolvedValueOnce([])

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('ok')
    expect(getOpenTillItemsByEmployee).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
    expect(res.tills).toEqual([])
  })

  it('sudo session → ok (bypasses ownership check)', async () => {
    authenticateAsSudoSession()
    vi.mocked(getOpenTillItemsByEmployee).mockResolvedValueOnce([])

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('ok')
    expect(getOpenTillItemsByEmployee).toHaveBeenCalledWith(SITE_ID, expect.any(Date))
  })

  // ── Happy path: returns itemised tills ────────────────────────────────────

  it('happy path → tills array propagated with items superset', async () => {
    authenticateAsAdminSession()
    const mockTills = [
      {
        employeeId: 'emp-2',
        name: 'Bea',
        active: true,
        total: 75,
        count: 3,
        items: [
          { id: 'te-3', kind: 'sunbed', label: 'Hamaca 12-2', amount: 25, at: new Date() },
          { id: 'te-4', kind: 'sunbed', label: 'Hamaca 13-1', amount: 25, at: new Date() },
          { id: 'te-5', kind: 'rental', label: 'Paddle board', amount: 25, at: new Date() },
        ],
      },
    ]
    vi.mocked(getOpenTillItemsByEmployee).mockResolvedValueOnce(mockTills as any)

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('ok')
    expect(res.tills).toHaveLength(1)
    expect(res.tills![0].items).toHaveLength(3)
    expect(res.tills![0].total).toBe(75)
    // items sum matches total
    const itemSum = res.tills![0].items.reduce((s, i) => s + i.amount, 0)
    expect(itemSum).toBe(75)
  })

  it('empty roster → ok with empty tills array', async () => {
    authenticateAsAdminSession()
    vi.mocked(getOpenTillItemsByEmployee).mockResolvedValueOnce([])

    const res = await getOpenTillItems(SITE_ID)
    expect(res.status).toBe('ok')
    expect(res.tills).toEqual([])
  })
})

// ─── getManageTrends ─────────────────────────────────────────────────────────

describe('getManageTrends', () => {
  // Gate: verifySiteAdmin — same as getTillDayReport / closeDay / getDayShiftItems.
  // Requires 'admin' in token resources, or owner/sudo session.
  // Window math must be IDENTICAL to the accounting trend actions (same
  // TREND_WINDOWS, same last-N-days formula).

  const OTHER_ID = 'other-user'

  function authenticateAsAdminSession() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  function authenticateAsSudoSession() {
    mockAuth.mockResolvedValue({ user: { id: 'sudo-user' } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: true } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  function authenticateAsAdminToken() {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue({
      id: 'admin-token-key',
      userId: OWNER_ID,
      resources: ['admin'],
      expires: new Date(Date.now() + 3_600_000),
    } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  // ── Auth gate: reject scenarios ───────────────────────────────────────────

  it('no session, no token → error; does not call analytics functions', async () => {
    // Gate must fire before any analytics query.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getManageTrends(SITE_ID, 30)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
    expect(getRevenueByChannelByDay).not.toHaveBeenCalled()
    expect(getOccupancyByDay).not.toHaveBeenCalled()
    expect(getReservationDayStats).not.toHaveBeenCalled()
  })

  it('wrong-owner session → error; does not call analytics functions', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)

    const res = await getManageTrends(SITE_ID, 30)
    expect(res.status).toBe('error')
    expect(getRevenueByChannelByDay).not.toHaveBeenCalled()
  })

  it('plain manage token (no admin resource) → error; does not call analytics functions', async () => {
    // verifySiteAdmin checks hasSome: ['admin'] — a plain manage_site token is rejected.
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getManageTrends(SITE_ID, 30, 'plain-manage-token')
    expect(res.status).toBe('error')
    expect(getRevenueByChannelByDay).not.toHaveBeenCalled()
  })

  // ── Auth gate: allow scenarios ────────────────────────────────────────────

  it('admin token → ok; calls all three analytics queries', async () => {
    authenticateAsAdminToken()

    const res = await getManageTrends(SITE_ID, 30, 'admin-token-key')
    expect(res.status).toBe('ok')
    expect(getRevenueByChannelByDay).toHaveBeenCalledWith(SITE_ID, expect.any(Date), expect.any(Date))
    expect(getOccupancyByDay).toHaveBeenCalledWith(SITE_ID, expect.any(Date), expect.any(Date))
    expect(getReservationDayStats).toHaveBeenCalledWith(SITE_ID, expect.any(Date), expect.any(Date))
  })

  it('owner session → ok (session path through verifySiteAdmin)', async () => {
    authenticateAsAdminSession()

    const res = await getManageTrends(SITE_ID, 7)
    expect(res.status).toBe('ok')
  })

  it('sudo session → ok (bypasses ownership check)', async () => {
    authenticateAsSudoSession()

    const res = await getManageTrends(SITE_ID, 30)
    expect(res.status).toBe('ok')
  })

  // ── Happy-path: return shape ──────────────────────────────────────────────

  it('returns revenue, occupancy, operations with rows and summary', async () => {
    authenticateAsAdminSession()

    const mockRevenueRows = [{ date: '2025-07-01', cash: 50, qr: 20, online: 30, total: 100 }]
    const mockOccupancyRows = [{
      date: '2025-07-01', capacity: 10, blocked: 2, sellable: 8,
      occupied: 6, comps: 1, held: 0, unconfirmed: 0, occupancyPct: 75,
    }]
    const mockOperationsRows = [{ date: '2025-07-01', rentedSeats: 6, revenue: 150 }]
    vi.mocked(getRevenueByChannelByDay).mockResolvedValueOnce(mockRevenueRows as any)
    vi.mocked(getOccupancyByDay).mockResolvedValueOnce(mockOccupancyRows as any)
    vi.mocked(getReservationDayStats).mockResolvedValueOnce(mockOperationsRows as any)

    const res = await getManageTrends(SITE_ID, 7)
    expect(res.status).toBe('ok')
    expect(res.revenue).toMatchObject({ rows: mockRevenueRows, summary: expect.any(Object) })
    expect(res.occupancy).toMatchObject({ rows: mockOccupancyRows, summary: expect.any(Object) })
    expect(res.operations).toMatchObject({ rows: mockOperationsRows, summary: expect.any(Object) })
  })

  it('returns the clamped days value in the response', async () => {
    authenticateAsAdminSession()

    const res = await getManageTrends(SITE_ID, 30)
    expect(res.days).toBe(30)
  })

  // ── days validation / clamp ───────────────────────────────────────────────

  it('unknown days value (e.g. 14) → clamps to 30 and returns ok', async () => {
    // Accounting actions clamp to 30 for unknown window values;
    // getManageTrends must do the same (window-parity).
    authenticateAsAdminSession()

    const res = await getManageTrends(SITE_ID, 14)
    expect(res.status).toBe('ok')
    expect(res.days).toBe(30)
  })

  it('accepts all valid TREND_WINDOWS values: 1, 7, 30, 365', async () => {
    // All four windows must be accepted without clamping.
    for (const w of [1, 7, 30, 365]) {
      authenticateAsAdminSession()
      const res = await getManageTrends(SITE_ID, w)
      expect(res.status).toBe('ok')
      expect(res.days).toBe(w)
    }
  })

  // ── Window-parity: same bounds as accounting actions ──────────────────────

  it('window bounds match accounting trend formula: from = to - (window-1)*DAY_MS', async () => {
    // The key invariant: getManageTrends must use exactly the same rolling-window
    // math as getRevenueChannelTrend / getOccupancyTrend / getOperationsTrend in
    // accounting/actions.ts. We verify this by inspecting the Date args passed to
    // one of the analytics calls.
    authenticateAsAdminSession()

    const before = Date.now()
    await getManageTrends(SITE_ID, 7)
    const after = Date.now()

    const [[, fromArg, toArg]] = vi.mocked(getRevenueByChannelByDay).mock.calls
    // `to` is Date.now() at call time — must be between our before/after bookend.
    expect(toArg.getTime()).toBeGreaterThanOrEqual(before)
    expect(toArg.getTime()).toBeLessThanOrEqual(after)
    // `from` is exactly (window-1) days before `to`.
    const DAY_MS = 24 * 60 * 60 * 1000
    expect(toArg.getTime() - fromArg.getTime()).toBe((7 - 1) * DAY_MS)
  })
})

// ─── getManageTrendsCsv ───────────────────────────────────────────────────────

describe('getManageTrendsCsv', () => {
  // Gate: verifySiteAdmin — same as getManageTrends.
  // Mirrors getRevenueCsv in accounting/actions.ts: same window, same
  // getReservationDayStats + toFiguresCsv call chain.

  const OTHER_ID = 'other-user'

  function authenticateAsAdminSession() {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  function authenticateAsAdminToken() {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue({
      id: 'admin-token-key',
      userId: OWNER_ID,
      resources: ['admin'],
      expires: new Date(Date.now() + 3_600_000),
    } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)
  }

  // ── Auth gate: reject scenarios ───────────────────────────────────────────

  it('no session, no token → error; does not call getReservationDayStats', async () => {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getManageTrendsCsv(SITE_ID, 30)
    expect(res.status).toBe('error')
    expect(res.errors).toBeDefined()
    expect(getReservationDayStats).not.toHaveBeenCalled()
  })

  it('wrong-owner session → error; does not call getReservationDayStats', async () => {
    mockAuth.mockResolvedValue({ user: { id: OTHER_ID } } as any)
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ sudo: false } as any)
    vi.mocked(prisma.site.findUnique).mockResolvedValue({ userId: OWNER_ID } as any)

    const res = await getManageTrendsCsv(SITE_ID, 30)
    expect(res.status).toBe('error')
    expect(getReservationDayStats).not.toHaveBeenCalled()
  })

  it('plain manage token (no admin resource) → error; does not call getReservationDayStats', async () => {
    mockAuth.mockResolvedValue(null)
    vi.mocked(prisma.securityToken.findUnique).mockResolvedValue(null)

    const res = await getManageTrendsCsv(SITE_ID, 30, 'plain-manage-token')
    expect(res.status).toBe('error')
    expect(getReservationDayStats).not.toHaveBeenCalled()
  })

  // ── Auth gate: allow scenarios ────────────────────────────────────────────

  it('admin token → ok; calls getReservationDayStats and toFiguresCsv', async () => {
    authenticateAsAdminToken()
    vi.mocked(toFiguresCsv).mockReturnValueOnce('date,sunbeds,revenue\n2025-07-01,3,150.00\n')

    const res = await getManageTrendsCsv(SITE_ID, 7, 'admin-token-key')
    expect(res.status).toBe('ok')
    expect(getReservationDayStats).toHaveBeenCalledWith(SITE_ID, expect.any(Date), expect.any(Date))
    expect(toFiguresCsv).toHaveBeenCalled()
  })

  it('owner session → ok (session path through verifySiteAdmin)', async () => {
    authenticateAsAdminSession()

    const res = await getManageTrendsCsv(SITE_ID, 30)
    expect(res.status).toBe('ok')
    expect(res.csv).toBeDefined()
  })

  // ── Happy-path: return shape ──────────────────────────────────────────────

  it('returns { status: ok, csv } where csv is a string', async () => {
    authenticateAsAdminSession()
    vi.mocked(toFiguresCsv).mockReturnValueOnce('date,sunbeds,revenue\n2025-07-01,5,200.00\n')

    const res = await getManageTrendsCsv(SITE_ID, 30)
    expect(res.status).toBe('ok')
    expect(typeof res.csv).toBe('string')
    expect(res.csv).toContain('date,sunbeds,revenue')
  })

  // ── days validation / clamp ───────────────────────────────────────────────

  it('unknown days value (e.g. 10) → clamps to 30', async () => {
    authenticateAsAdminSession()

    // Verify the clamp by inspecting the time delta of the Date args.
    await getManageTrendsCsv(SITE_ID, 10)

    const [[, fromArg, toArg]] = vi.mocked(getReservationDayStats).mock.calls
    const DAY_MS = 24 * 60 * 60 * 1000
    // Should be a 30-day window: (30-1) * DAY_MS
    expect(toArg.getTime() - fromArg.getTime()).toBe((30 - 1) * DAY_MS)
  })

  it('valid days value 7 → uses 7-day window', async () => {
    authenticateAsAdminSession()

    await getManageTrendsCsv(SITE_ID, 7)

    const [[, fromArg, toArg]] = vi.mocked(getReservationDayStats).mock.calls
    const DAY_MS = 24 * 60 * 60 * 1000
    expect(toArg.getTime() - fromArg.getTime()).toBe((7 - 1) * DAY_MS)
  })
})
