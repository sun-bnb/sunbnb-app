import { describe, it, expect, vi, beforeEach } from 'vitest'
import { refundPaymentFull } from './refund-payment'
import { issueReservationRefund } from '@repo/data/refund'
import { fetchProviderPayment } from '@repo/data/payment-provider-state'
import { settleRefundedByRef } from '@repo/data/payment-confirm'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fetchProviderPayment).mockResolvedValue({ state: 'pending', amount: null } as any)
})

describe('refundPaymentFull', () => {
  it('returns ok when the neutral refund succeeds, without asking the provider', async () => {
    vi.mocked(issueReservationRefund).mockResolvedValue({ status: 'ok', provider: 'mollie' } as any)
    expect(await refundPaymentFull('tr_1', 'p-1')).toEqual({ status: 'ok', alreadyRefunded: false })
    expect(fetchProviderPayment).not.toHaveBeenCalled()
  })

  it('treats a payment the provider reports refunded as success and re-runs the fee settlement', async () => {
    vi.mocked(issueReservationRefund).mockResolvedValue({ status: 'error', error: '422' } as any)
    vi.mocked(fetchProviderPayment).mockResolvedValue({ state: 'refunded', amount: null } as any)
    expect(await refundPaymentFull('tr_1', 'p-1')).toEqual({ status: 'ok', alreadyRefunded: true })
    expect(settleRefundedByRef).toHaveBeenCalledWith('tr_1')
  })

  it('keeps the original error when the payment is not refunded', async () => {
    vi.mocked(issueReservationRefund).mockResolvedValue({ status: 'error', error: 'boom', reason: 'permission' } as any)
    expect(await refundPaymentFull('tr_1', 'p-1')).toEqual({ status: 'error', error: 'boom', needsReconnect: true })
    expect(settleRefundedByRef).not.toHaveBeenCalled()
  })

  it('keeps the original error when the provider cannot be asked', async () => {
    vi.mocked(issueReservationRefund).mockResolvedValue({ status: 'error', error: 'boom' } as any)
    vi.mocked(fetchProviderPayment).mockRejectedValue(new Error('timeout'))
    expect(await refundPaymentFull('tr_1', 'p-1')).toMatchObject({ status: 'error', error: 'boom' })
  })
})
