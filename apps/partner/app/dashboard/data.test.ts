import { describe, it, expect, vi, beforeEach } from 'vitest'
import prisma from '@repo/data/PrismaCient'
import { getDashboardData } from './data'


const p = prisma as any

describe('dashboard fees: guest service fee invoices are not venue commission (track 035)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    p.site.findMany.mockResolvedValue([])
    p.invoice.aggregate = vi.fn().mockResolvedValue({ _sum: { totalAmount: 0 } })
    p.$queryRaw.mockResolvedValue([])
    p.reservation.findMany.mockResolvedValue([])
    p.reservation.count.mockResolvedValue(0)
    p.order.count.mockResolvedValue(0)
  })

  it('the YTD platform-fee aggregate excludes GUEST (recipientType null only)', async () => {
    await getDashboardData('u1')
    const platformCalls = p.invoice.aggregate.mock.calls.filter(
      (c: any[]) => c[0].where.issuerType === 'PLATFORM',
    )
    expect(platformCalls).toHaveLength(1)
    expect(platformCalls[0][0].where).toHaveProperty('recipientType', null)
  })

  it('the monthly fees SQL only sums PLATFORM invoices with recipient_type IS NULL', async () => {
    await getDashboardData('u1')
    const strings = p.$queryRaw.mock.calls[0][0] as string[]
    const sql = strings.join('?')
    expect(sql).toMatch(/issuer_type = 'PLATFORM'\s+AND i\.recipient_type IS NULL/)
  })
})
