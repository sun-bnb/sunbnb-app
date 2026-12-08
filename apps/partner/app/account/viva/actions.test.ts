import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({
  auth: vi.fn().mockResolvedValue(null),
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}))

// `@repo/data/viva` has no vitest.config.ts alias (it doesn't import prisma —
// server-only fetch, like `@/app/api/_lib/mollie`), so mock it outright.
vi.mock('@repo/data/viva', () => ({
  getVivaAccountsClient: vi.fn(),
}))

// Viva is parked (founder 2026-12-08). The suites below test Viva's own logic, so un-park it by
// default; the 'parked' suite at the bottom flips it back on.
const mockParked = vi.hoisted(() => ({ value: false }))
vi.mock('@repo/data/payment-providers/availability', async (importActual) => ({
  ...(await importActual<typeof import('@repo/data/payment-providers/availability')>()),
  isParkedProvider: () => mockParked.value,
}))

import { connectViva, refreshVivaStatus, disconnectViva } from './actions'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { getVivaAccountsClient } from '@repo/data/viva'
import { revalidatePath } from 'next/cache'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'

const mockSync = vi.mocked(syncEffectiveProvider)

const mockAuth = vi.mocked(auth)
const mockGetVivaAccountsClient = vi.mocked(getVivaAccountsClient)

const OWNER_ID = 'owner-1'
const OTHER_ID = 'other-partner'
const ACCOUNT_ID = 'stub_acct_1'

const mockClient = {
  createConnectedAccount: vi.fn(),
  getConnectedAccount: vi.fn(),
}

beforeEach(() => {
  vi.clearAllMocks()
  mockParked.value = false
  mockAuth.mockResolvedValue(null)
  mockGetVivaAccountsClient.mockReturnValue(mockClient as any)
  process.env.NEXT_PUBLIC_APP_URL = 'https://local.sunbnb.app:3001'
})

// ─── connectViva ─────────────────────────────────────────────────────────────

describe('connectViva', () => {
  it('re-syncs the effective provider after creating the connected account', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'a@b.c', vivaAccountId: null } as any)
    mockClient.createConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      invitation: { redirectUrl: 'https://viva.test/x' },
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)
    mockSync.mockRejectedValueOnce(new Error('db down'))

    const res = await connectViva()

    expect(res.status).toBe('ok') // sync failure never fails the request
    expect(mockSync).toHaveBeenCalledWith(OWNER_ID)
  })

  it('re-syncs the effective provider when it refreshes an already-connected account', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'a@b.c', vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockResolvedValue({ accountId: ACCOUNT_ID, verificationStatus: 'verified', merchantId: 'm1' })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await connectViva()

    expect(mockSync).toHaveBeenCalledWith(OWNER_ID)
  })

  it('returns error when not authenticated', async () => {
    const result = await connectViva()
    expect(result).toEqual({ status: 'error', message: 'Not authenticated' })
    expect(mockClient.createConnectedAccount).not.toHaveBeenCalled()
  })

  it('returns error when NEXT_PUBLIC_APP_URL is missing', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    delete process.env.NEXT_PUBLIC_APP_URL

    const result = await connectViva()

    expect(result.status).toBe('error')
    expect(mockClient.createConnectedAccount).not.toHaveBeenCalled()
  })

  it('returns error when no partner account exists', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue(null)

    const result = await connectViva()

    expect(result).toEqual({ status: 'error', message: 'No partner account found' })
  })

  it('creates a connected account and persists it when none exists yet', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({
      email: 'partner@example.com',
      vivaAccountId: null,
    } as any)
    mockClient.createConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      invitation: { email: 'partner@example.com', redirectUrl: 'https://viva.example/onboard/1', created: '2026-08-30' },
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    const result = await connectViva()

    expect(result).toEqual({ status: 'ok', redirectUrl: 'https://viva.example/onboard/1', alreadyConnected: false })
    expect(mockClient.createConnectedAccount).toHaveBeenCalledWith({
      email: 'partner@example.com',
      returnUrl: 'https://local.sunbnb.app:3001/account/viva?connected=1',
      branding: { partnerName: 'Sunbnb', logoUrl: 'https://local.sunbnb.app:3001/logo-lila.png' },
    })
    const updates = vi.mocked(prisma.partnerAccount.update).mock.calls.map((c) => c[0].data)
    // the id is the FIRST, minimal write; status/connectedAt follow
    expect(updates[0]).toEqual({ vivaAccountId: ACCOUNT_ID })
    expect(updates[1]).toMatchObject({ vivaVerificationStatus: 'pending' })
    expect(revalidatePath).toHaveBeenCalledWith('/account/viva')
  })

  /**
   * BUG-REVEALING: idempotency. A partner who already has a `vivaAccountId`
   * must NEVER hit createConnectedAccount again — that mints a brand-new
   * account at Viva every time and orphans the first one.
   */
  it('is idempotent — does not re-create when vivaAccountId already set, refreshes instead', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({
      email: 'partner@example.com',
      vivaAccountId: ACCOUNT_ID,
    } as any)
    mockClient.getConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      verificationStatus: 'pending',
      merchantId: undefined,
      raw: {},
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    const result = await connectViva()

    expect(result).toEqual({ status: 'ok', redirectUrl: null, alreadyConnected: true })
    expect(mockClient.createConnectedAccount).not.toHaveBeenCalled()
    expect(mockClient.getConnectedAccount).toHaveBeenCalledWith(ACCOUNT_ID)
  })

  it('scopes the create to session.user.id — cannot connect another partner', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({
      email: 'partner@example.com',
      vivaAccountId: null,
    } as any)
    mockClient.createConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      invitation: { email: 'partner@example.com', redirectUrl: 'https://viva.example/onboard/1', created: '2026-08-30' },
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await connectViva()

    const [call] = vi.mocked(prisma.partnerAccount.findUnique).mock.calls
    expect(call[0].where).toEqual({ userId: OWNER_ID })
    expect(call[0].where.userId).not.toBe(OTHER_ID)
  })

  it('returns error (not a throw) when Viva create fails', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({
      email: 'partner@example.com',
      vivaAccountId: null,
    } as any)
    mockClient.createConnectedAccount.mockRejectedValue(new Error('viva down'))

    const result = await connectViva()

    expect(result.status).toBe('error')
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })
})

// ─── refreshVivaStatus ────────────────────────────────────────────────────────

describe('refreshVivaStatus', () => {
  it('re-syncs the effective provider after writing the new status', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockResolvedValue({ accountId: ACCOUNT_ID, verificationStatus: 'verified', merchantId: 'm1' })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await refreshVivaStatus()

    expect(mockSync).toHaveBeenCalledWith(OWNER_ID)
  })

  it('returns error when not authenticated', async () => {
    const result = await refreshVivaStatus()
    expect(result).toEqual({ status: 'error', message: 'Not authenticated' })
    expect(mockClient.getConnectedAccount).not.toHaveBeenCalled()
  })

  it('returns error when no Viva account connected yet', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: null } as any)

    const result = await refreshVivaStatus()

    expect(result).toEqual({ status: 'error', message: 'No Viva account connected yet' })
  })

  it('writes merchantId once Viva reports the account verified', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      verificationStatus: 'verified',
      merchantId: 'merchant-xyz',
      raw: {},
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    const result = await refreshVivaStatus()

    expect(result).toEqual({ status: 'ok', verificationStatus: 'verified', merchantId: 'merchant-xyz' })
    expect(prisma.partnerAccount.update).toHaveBeenCalledWith({
      where: { userId: OWNER_ID },
      data: { vivaVerificationStatus: 'verified', vivaMerchantId: 'merchant-xyz' },
    })
  })

  it('writes null merchantId while still pending', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      verificationStatus: 'pending',
      merchantId: undefined,
      raw: {},
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    const result = await refreshVivaStatus()

    expect(result).toEqual({ status: 'ok', verificationStatus: 'pending', merchantId: null })
  })

  it('revalidates /account/viva on success', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID,
      verificationStatus: 'pending',
      raw: {},
    })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await refreshVivaStatus()

    expect(revalidatePath).toHaveBeenCalledWith('/account/viva')
  })

  it('returns error (not a throw) when the Viva lookup fails', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockRejectedValue(new Error('network error'))

    const result = await refreshVivaStatus()

    expect(result.status).toBe('error')
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })
})

// ─── disconnectViva ───────────────────────────────────────────────────────────

describe('disconnectViva', () => {
  it('re-syncs the effective provider after clearing the connection', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await disconnectViva()

    expect(mockSync).toHaveBeenCalledWith(OWNER_ID)
  })

  it('returns error when not authenticated', async () => {
    const result = await disconnectViva()
    expect(result).toEqual({ status: 'error', message: 'Not authenticated' })
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
  })

  it('clears all five viva* fields, scoped to session.user.id', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    const result = await disconnectViva()

    expect(result).toEqual({ status: 'ok' })
    expect(prisma.partnerAccount.update).toHaveBeenCalledWith({
      where: { userId: OWNER_ID },
      data: {
        vivaAccountId: null,
        vivaMerchantId: null,
        vivaVerificationStatus: null,
        vivaSourceCode: null,
        vivaConnectedAt: null,
      },
    })
  })

  it('does not touch VivaTerminal rows', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await disconnectViva()

    expect(prisma.vivaTerminal.delete).not.toHaveBeenCalled()
    expect(prisma.vivaTerminal.upsert).not.toHaveBeenCalled()
  })

  it('revalidates /account/viva on success', async () => {
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)

    await disconnectViva()

    expect(revalidatePath).toHaveBeenCalledWith('/account/viva')
  })
})

// ─── onboarding matrix additions ──────────────────────────────────────────────

const signedIn = () => mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)

describe('Viva onboarding — extra state logic', () => {
  it('a second connectViva after the first never creates a second merchant', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)
    mockClient.createConnectedAccount.mockResolvedValue({
      accountId: ACCOUNT_ID, invitation: { redirectUrl: 'https://viva.test/invite' }, raw: {},
    })
    mockClient.getConnectedAccount.mockResolvedValue({ accountId: ACCOUNT_ID, verificationStatus: 'pending', raw: {} })

    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValueOnce({ email: 'p@x.com', vivaAccountId: null } as any)
    const first = await connectViva()
    expect(first).toEqual({ status: 'ok', redirectUrl: 'https://viva.test/invite', alreadyConnected: false })

    // the second click sees the id the first one persisted
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValueOnce({ email: 'p@x.com', vivaAccountId: ACCOUNT_ID } as any)
    const second = await connectViva()
    expect(second).toEqual({ status: 'ok', redirectUrl: null, alreadyConnected: true })
    expect(mockClient.createConnectedAccount).toHaveBeenCalledTimes(1)
  })

  it.each(['pending', 'verified', 'rejected', 'unknown'] as const)(
    'refreshVivaStatus persists the %s status verbatim and syncs the provider',
    async (verificationStatus) => {
      signedIn()
      vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
      vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)
      mockClient.getConnectedAccount.mockResolvedValue({
        accountId: ACCOUNT_ID, verificationStatus, merchantId: verificationStatus === 'verified' ? 'm_1' : undefined, raw: {},
      })
      const res = await refreshVivaStatus()
      expect(res).toMatchObject({ status: 'ok', verificationStatus })
      expect(prisma.partnerAccount.update).toHaveBeenCalledWith({
        where: { userId: OWNER_ID },
        data: { vivaVerificationStatus: verificationStatus, vivaMerchantId: verificationStatus === 'verified' ? 'm_1' : null },
      })
      expect(mockSync).toHaveBeenCalledWith(OWNER_ID)
    },
  )

  it('a verified -> pending regression clears the stored merchant id', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)
    mockClient.getConnectedAccount.mockResolvedValue({ accountId: ACCOUNT_ID, verificationStatus: 'pending', raw: {} })
    await refreshVivaStatus()
    expect(vi.mocked(prisma.partnerAccount.update).mock.calls[0][0].data).toEqual({
      vivaVerificationStatus: 'pending', vivaMerchantId: null,
    })
  })

  it('connect on an already-connected account: a Viva lookup failure is an error and writes nothing', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'p@x.com', vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockRejectedValue(new Error('viva 500'))
    const res = await connectViva()
    expect(res.status).toBe('error')
    expect(mockClient.createConnectedAccount).not.toHaveBeenCalled()
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it('a failed refresh never syncs the provider or revalidates', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ vivaAccountId: ACCOUNT_ID } as any)
    mockClient.getConnectedAccount.mockRejectedValue(new Error('viva 500'))
    await refreshVivaStatus()
    expect(mockSync).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('the create call carries the partner email and a return URL on this app', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'venue@x.com', vivaAccountId: null } as any)
    vi.mocked(prisma.partnerAccount.update).mockResolvedValue({} as any)
    mockClient.createConnectedAccount.mockResolvedValue({ accountId: 'a', invitation: { redirectUrl: 'u' }, raw: {} })
    await connectViva()
    expect(mockClient.createConnectedAccount).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'venue@x.com', returnUrl: 'https://local.sunbnb.app:3001/account/viva?connected=1' }),
    )
  })

  it('disconnect when unauthenticated writes nothing', async () => {
    await disconnectViva()
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })

  it('create succeeded but storing the id failed -> error says do not retry, logs the account id', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'p@x.com', vivaAccountId: null } as any)
    mockClient.createConnectedAccount.mockResolvedValue({ accountId: 'orphan_1', invitation: { redirectUrl: 'u' }, raw: {} })
    vi.mocked(prisma.partnerAccount.update).mockRejectedValue(new Error('db down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await connectViva()
    expect(res.status).toBe('error')
    expect((res as any).message).toMatch(/created/i)
    expect((res as any).message).toMatch(/do not try again/i)
    expect(spy.mock.calls.some((c) => String(c[0]).includes('orphan_1'))).toBe(true)
    expect(mockClient.createConnectedAccount).toHaveBeenCalledTimes(1)
    expect(mockSync).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('the id write succeeded but the status write failed -> resumable: the stored id survives', async () => {
    signedIn()
    vi.mocked(prisma.partnerAccount.findUnique).mockResolvedValue({ email: 'p@x.com', vivaAccountId: null } as any)
    mockClient.createConnectedAccount.mockResolvedValue({ accountId: 'a1', invitation: { redirectUrl: 'u' }, raw: {} })
    vi.mocked(prisma.partnerAccount.update).mockResolvedValueOnce({} as any).mockRejectedValueOnce(new Error('db'))
    const res = await connectViva()
    expect(res.status).toBe('error')
    expect(vi.mocked(prisma.partnerAccount.update).mock.calls[0][0].data).toEqual({ vivaAccountId: 'a1' })
  })
})

// ─── parked (founder 2026-12-08) ─────────────────────────────────────────────

describe('Viva actions while parked', () => {
  beforeEach(() => {
    mockParked.value = true
    mockAuth.mockResolvedValue({ user: { id: OWNER_ID } } as any)
  })

  it.each([
    ['connectViva', () => connectViva()],
    ['refreshVivaStatus', () => refreshVivaStatus()],
    ['disconnectViva', () => disconnectViva()],
  ])('%s refuses and touches neither Viva nor the database', async (_name, run) => {
    const res = await run()
    expect(res).toEqual({ status: 'error', message: 'Viva is not available' })
    expect(mockGetVivaAccountsClient).not.toHaveBeenCalled()
    expect(prisma.partnerAccount.findUnique).not.toHaveBeenCalled()
    expect(prisma.partnerAccount.update).not.toHaveBeenCalled()
    expect(mockSync).not.toHaveBeenCalled()
  })
})
