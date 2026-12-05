import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/api/_lib/mollie', () => ({}))
vi.mock('@repo/data/email', () => ({ sendEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@repo/table-reservations-core', () => ({
  confirmationEmailHtml: vi.fn().mockReturnValue('<p>ok</p>'),
}))

import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'
import {
  confirmPaidByRef,
  failPaymentByRef,
  settleRefundedByRef,
  findPaymentEntityByRef,
} from '@repo/data/payment-confirm'
import { sendEmail } from '@repo/data/email'
import {
  parsePaymentMeta,
  onPaymentState,
  findPaymentEntity,
  afterConfirmed,
  type PaymentMeta,
} from './payment-events'

const meta = (type: PaymentMeta['type']): PaymentMeta => ({ type, entityId: 'e1' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'confirmed' })
  vi.mocked(failPaymentByRef).mockResolvedValue({ outcome: 'failed' })
  vi.mocked(findPaymentEntityByRef).mockResolvedValue(null)
  vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue({
    id: 'e1', depositStatus: 'pending', guestEmail: 'g@example.com', guestName: 'G',
    restaurant: { name: 'R', slug: 'r', tagline: null },
  } as any)
})

describe('onPaymentState — paid goes through the guarded confirm', () => {
  it.each(['reservation', 'order', 'rental-booking', 'table-deposit', 'tab'] as const)(
    '%s: confirmPaidByRef(ref, { providerAmount }) and never processConfirmed* directly',
    async (type) => {
      const res = await onPaymentState(meta(type), 'tr_1', 'paid', { providerAmount: 12.5 })
      expect(confirmPaidByRef).toHaveBeenCalledWith('tr_1', { providerAmount: 12.5 })
      expect(res).toEqual({ outcome: 'confirmed' })
    },
  )

  it('G1: reaches confirmPaidByRef when there is NO payable for the ref (meta null) so it can be refunded', async () => {
    vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'orphan_refunded' })
    const res = await onPaymentState(null, 'tr_gone', 'paid')
    expect(confirmPaidByRef).toHaveBeenCalledWith('tr_gone', { providerAmount: undefined })
    expect(res.outcome).toBe('orphan_refunded')
  })

  it('returns the outcome of an orphan so callers can stop mutating', async () => {
    vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'orphan_refund_failed' })
    expect((await onPaymentState(meta('reservation'), 'tr_1', 'paid')).outcome).toBe('orphan_refund_failed')
  })

  it('deposit confirmation email: sent when THIS call confirmed', async () => {
    vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'confirmed', kind: 'table-deposit', entityId: 'e1' })
    await onPaymentState(meta('table-deposit'), 'tr_1', 'paid')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'g@example.com' }))
  })

  it.each(['already', 'orphan_refunded', 'orphan_refund_failed', 'orphan_refunding', 'unknown_ref'] as const)(
    'deposit confirmation email: NOT sent for outcome %s (exactly once whichever path wins)',
    async (outcome) => {
      vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome, kind: 'table-deposit', entityId: 'e1' })
      await onPaymentState(meta('table-deposit'), 'tr_1', 'paid')
      expect(sendEmail).not.toHaveBeenCalled()
    },
  )

  it('no deposit email for a confirmed non-deposit payable', async () => {
    vi.mocked(confirmPaidByRef).mockResolvedValue({ outcome: 'confirmed', kind: 'reservation', entityId: 'e1' })
    await onPaymentState(meta('reservation'), 'tr_1', 'paid')
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('a deposit without a guest email sends nothing and does not throw', async () => {
    vi.mocked(prisma.tableReservation.findUnique).mockResolvedValue({ id: 'e1', guestEmail: null, restaurant: { name: 'R' } } as any)
    await expect(afterConfirmed({ outcome: 'confirmed', kind: 'table-deposit', entityId: 'e1' })).resolves.toBeUndefined()
    expect(sendEmail).not.toHaveBeenCalled()
  })
})

describe('onPaymentState — failed goes through failPaymentByRef (acts only on the CURRENT ref)', () => {
  it.each(['reservation', 'order', 'rental-booking', 'table-deposit', 'tab'] as const)('%s', async (type) => {
    const res = await onPaymentState(meta(type), 'tr_1', 'failed')
    expect(failPaymentByRef).toHaveBeenCalledWith('tr_1')
    expect(res.outcome).toBe('failed')
  })

  it('stale ref: no per-kind write happens in the app (the guarded function decides)', async () => {
    vi.mocked(failPaymentByRef).mockResolvedValue({ outcome: 'stale' })
    const res = await onPaymentState(meta('tab'), 'tr_old', 'failed')
    expect(res.outcome).toBe('stale')
    expect(prisma.tableTab.updateMany).not.toHaveBeenCalled()
    expect(prisma.order.updateMany).not.toHaveBeenCalled()
    expect(prisma.rentalBooking.updateMany).not.toHaveBeenCalled()
    expect(applyTransition).not.toHaveBeenCalled()
  })

  it('works with no payable (meta null)', async () => {
    vi.mocked(failPaymentByRef).mockResolvedValue({ outcome: 'unknown_ref' })
    expect((await onPaymentState(null, 'tr_x', 'failed')).outcome).toBe('unknown_ref')
  })
})

describe('onPaymentState — refunded: status writes, then fee settlement for every kind (G15)', () => {
  const holder = (m: PaymentMeta) => vi.mocked(findPaymentEntityByRef).mockResolvedValue(m)

  it('reservation -> pay.refund.webhook', async () => {
    holder(meta('reservation'))
    await onPaymentState(meta('reservation'), 'tr_1', 'refunded')
    expect(applyTransition).toHaveBeenCalledWith('e1', 'pay.refund.webhook')
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })
  it('order -> refunded', async () => {
    holder(meta('order'))
    await onPaymentState(meta('order'), 'tr_1', 'refunded')
    expect(prisma.order.updateMany).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { status: 'refunded' } })
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })
  it('rental-booking -> refunded', async () => {
    holder({ ...meta('rental-booking'), bookingIds: ['a'] })
    await onPaymentState(meta('rental-booking'), 'tr_1', 'refunded')
    expect(prisma.rentalBooking.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a'] } },
      data: { status: 'refunded' },
    })
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })
  it('table-deposit: no status write, fee settlement still runs', async () => {
    holder(meta('table-deposit'))
    await onPaymentState(meta('table-deposit'), 'tr_1', 'refunded')
    expect(prisma.tableReservation.update).not.toHaveBeenCalled()
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })
  it('tab warns, does not mutate, and still settles the fee', async () => {
    holder(meta('tab'))
    await onPaymentState(meta('tab'), 'tr_1', 'refunded')
    expect(console.warn).toHaveBeenCalled()
    expect(prisma.tableTab.updateMany).not.toHaveBeenCalled()
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })
  it('a refund for a ref no payable holds writes no status but still settles (provider-initiated refund of a gone payable)', async () => {
    await onPaymentState(meta('order'), 'tr_old', 'refunded')
    expect(prisma.order.updateMany).not.toHaveBeenCalled()
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_old')
  })
})

describe('parsePaymentMeta', () => {
  it('parses a JSON string and an object', () => {
    expect(parsePaymentMeta('{"type":"order","entityId":"o1"}')).toEqual({ type: 'order', entityId: 'o1' })
    expect(parsePaymentMeta({ type: 'tab', entityId: 't1' })).toEqual({ type: 'tab', entityId: 't1' })
  })
  it('rejects missing type / entityId, junk and non-objects', () => {
    expect(parsePaymentMeta({ entityId: 'x' })).toBeNull()
    expect(parsePaymentMeta({ type: 'order' })).toBeNull()
    expect(parsePaymentMeta('not json')).toBeNull()
    expect(parsePaymentMeta(null)).toBeNull()
    expect(parsePaymentMeta(42)).toBeNull()
  })
})

describe('findPaymentEntity', () => {
  it('delegates to findPaymentEntityByRef (same return shape)', async () => {
    const found = { type: 'order', entityId: 'o1', siteId: 's1' } as const
    vi.mocked(findPaymentEntityByRef).mockResolvedValue(found)
    expect(await findPaymentEntity('tr_x')).toBe(found)
    expect(findPaymentEntityByRef).toHaveBeenCalledWith('tr_x')
    vi.mocked(findPaymentEntityByRef).mockResolvedValue(null)
    expect(await findPaymentEntity('tr_y')).toBeNull()
  })
})
