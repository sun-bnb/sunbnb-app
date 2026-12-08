import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { selectPaymentProvider } from './actions'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'
import { revalidatePath } from 'next/cache'
import { PROVIDER_AVAILABILITY, offeredProviders } from '@repo/data/payment-providers/availability'

const mockAuth = vi.mocked(auth)
const mockSync = vi.mocked(syncEffectiveProvider)

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
})

function signIn(country: string | null) {
  mockAuth.mockResolvedValue({ user: { id: 'u1' } } as any)
  vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ country } as any)
}

describe('selectPaymentProvider', () => {
  it('rejects when not authenticated', async () => {
    const res = await selectPaymentProvider('mollie')
    expect(res.status).toBe('error')
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })

  it('rejects an invalid provider without writing', async () => {
    signIn('NL')
    expect(await selectPaymentProvider('paypal')).toEqual({ status: 'error', errors: ['Invalid payment provider'] })
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it.each([['US'], [null]])('rejects a provider not online in country %s', async (country) => {
    signIn(country)
    expect(await selectPaymentProvider('stripe')).toEqual({ status: 'error', errors: ['Not available in your country'] })
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it('writes the selection, syncs sites with the user id and returns the sync result', async () => {
    signIn('NL')
    mockSync.mockResolvedValueOnce({ selected: 'stripe', effective: 'mollie', changed: 0 })
    const res = await selectPaymentProvider('stripe')
    expect(prisma.partnerAccount.update).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { paymentProvider: 'stripe' },
    })
    expect(mockSync).toHaveBeenCalledWith('u1')
    expect(res).toEqual({ status: 'ok', selected: 'stripe', effective: 'mollie' })
    expect(revalidatePath).toHaveBeenCalledWith('/account/payments')
    expect(revalidatePath).toHaveBeenCalledWith('/sites')
  })
})

describe('selectPaymentProvider — parked providers', () => {
  it.each(['NL', 'ES', 'FI', 'GB'])('refuses Viva in %s with an explicit error and touches nothing', async (country) => {
    signIn(country)
    expect(await selectPaymentProvider('viva')).toEqual({ status: 'error', errors: ['This payment provider is not available'] })
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('is refused before the account is even read', async () => {
    signIn('NL')
    await selectPaymentProvider('viva')
    expect(prisma.partnerAccount.findUnique).not.toHaveBeenCalled()
  })
})

describe('selectPaymentProvider — country matrix', () => {
  // Hard-coded spot checks so a silent edit of the availability table is noticed here too.
  it.each([
    ['mollie', 'NL', true], ['mollie', 'ES', true], ['mollie', 'FI', true], ['mollie', 'IS', true],
    ['stripe', 'ES', true], ['stripe', 'FI', true], ['stripe', 'IS', false],
    ['mollie', 'US', false], ['stripe', 'US', false],
  ] as const)('%s in %s -> offered: %s', async (provider, country, offered) => {
    signIn(country)
    mockSync.mockResolvedValue({ selected: provider, effective: provider, changed: 0 })
    const res = await selectPaymentProvider(provider)
    if (offered) {
      expect(res.status).toBe('ok')
      expect(prisma.partnerAccount.update).toHaveBeenCalledTimes(1)
    } else {
      expect(res).toEqual({ status: 'error', errors: ['Not available in your country'] })
      expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
      expect(mockSync).not.toHaveBeenCalled()
    }
  })

  it('every provider x country in the availability table is accepted exactly when online', async () => {
    for (const provider of offeredProviders()) {
      for (const country of ['NL', 'ES', 'FI', 'IS', 'NO', 'CH', 'US', 'GB']) {
        vi.clearAllMocks()
        signIn(country)
        mockSync.mockResolvedValue({ selected: provider, effective: provider, changed: 0 })
        const expected = PROVIDER_AVAILABILITY[provider][country]?.online === true
        const res = await selectPaymentProvider(provider)
        expect(res.status, `${provider}/${country}`).toBe(expected ? 'ok' : 'error')
      }
    }
  })

  it('accepts a lower-case / padded country code from the partner account', async () => {
    signIn(' nl ')
    mockSync.mockResolvedValue({ selected: 'mollie', effective: 'mollie', changed: 0 })
    expect((await selectPaymentProvider('mollie')).status).toBe('ok')
  })
})

describe('selectPaymentProvider — selected vs effective', () => {
  it('a ready selection flips the effective provider with it', async () => {
    signIn('ES')
    mockSync.mockResolvedValue({ selected: 'stripe', effective: 'stripe', changed: 3 })
    expect(await selectPaymentProvider('stripe')).toEqual({ status: 'ok', selected: 'stripe', effective: 'stripe' })
  })

  it('a not-ready selection reports the old effective provider and still stores the selection', async () => {
    signIn('ES')
    mockSync.mockResolvedValue({ selected: 'stripe', effective: 'mollie', changed: 0 })
    const res = await selectPaymentProvider('stripe')
    expect(res).toEqual({ status: 'ok', selected: 'stripe', effective: 'mollie' })
    expect(prisma.partnerAccount.update).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { paymentProvider: 'stripe' } })
  })

  it('switching only rewrites the selection column — other providers stay connected', async () => {
    signIn('NL')
    mockSync.mockResolvedValue({ selected: 'stripe', effective: 'mollie', changed: 0 })
    await selectPaymentProvider('stripe')
    const data = vi.mocked(prisma.partnerAccount.update).mock.calls[0][0].data
    expect(Object.keys(data)).toEqual(['paymentProvider'])
  })

  it('persists the selection BEFORE syncing sites (sync reads the stored selection)', async () => {
    signIn('NL')
    const order: string[] = []
    vi.mocked(prisma.partnerAccount.update).mockImplementation((async () => { order.push('update') }) as any)
    mockSync.mockImplementation((async () => { order.push('sync'); return { selected: 'stripe', effective: 'mollie', changed: 0 } }) as any)
    await selectPaymentProvider('stripe')
    expect(order).toEqual(['update', 'sync'])
  })
})

describe('selectPaymentProvider — refusals touch nothing', () => {
  it('no partner account', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue(null)
    expect(await selectPaymentProvider('mollie')).toEqual({ status: 'error', errors: ['No partner account found'] })
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it.each(['', 'MOLLIE', 'paypal', 'mollie ', '__proto__'])('rejects invalid provider %j before any DB read', async (p) => {
    signIn('NL')
    expect(await selectPaymentProvider(p)).toEqual({ status: 'error', errors: ['Invalid payment provider'] })
    expect(prisma.partnerAccount.findUnique).not.toHaveBeenCalled()
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })

  it('unauthenticated does not even look up the account', async () => {
    await selectPaymentProvider('mollie')
    expect(prisma.partnerAccount.findUnique).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a session without a user is unauthenticated', async () => {
    mockAuth.mockResolvedValue({} as any)
    expect((await selectPaymentProvider('mollie')).status).toBe('error')
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })
})

describe('selectPaymentProvider — sync failure', () => {
  it('returns an error (not a throw) when the site sync fails, after the selection was stored', async () => {
    signIn('NL')
    mockSync.mockRejectedValueOnce(new Error('db down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await selectPaymentProvider('stripe')
    expect(res.status).toBe('error')
    expect(prisma.partnerAccount.update).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { paymentProvider: 'stripe' } })
    expect(revalidatePath).toHaveBeenCalledWith('/account/payments')
    spy.mockRestore()
  })
})
