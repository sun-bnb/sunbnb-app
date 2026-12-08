import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/app/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const headerMap = new Map<string, string>()
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => ({ get: (k: string) => headerMap.get(k) ?? null })),
}))

import {
  startStripeOnboarding,
  submitStripeBusinessProfile,
  submitStripeBankAccount,
  acceptStripeTerms,
  refreshStripeStatus,
  disconnectStripe,
} from './actions'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import {
  acceptTos,
  attachExternalAccount,
  createConnectedAccount,
  retrieveAccountSnapshot,
  updateBusinessProfile,
  StripeManagedAccountError,
} from '@repo/data/stripe'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'

const mockAuth = vi.mocked(auth)
const findUnique = vi.mocked(prisma.partnerAccount.findUnique)
const update = vi.mocked(prisma.partnerAccount.update)

const SNAP = {
  accountId: 'acct_1',
  chargesEnabled: true,
  payoutsEnabled: false,
  detailsSubmitted: true,
  currentlyDue: ['a'],
  eventuallyDue: [],
  pastDue: ['b'],
  disabledReason: null,
  errors: [],
  status: 'in_progress' as const,
  requirementCollection: 'application' as const,
}
const EXPECTED_COLUMNS = {
  stripeConnectChargesEnabled: true,
  stripeConnectPayoutsEnabled: false,
  stripeConnectDetailsSubmitted: true,
  stripeConnectOnboardingStatus: 'in_progress',
  stripeConnectRequirementsDue: ['a', 'b'],
}

const address = { line1: 'x 1', city: 'Palma', postal_code: '07001', country: 'ES' }
const person = {
  first_name: 'A',
  last_name: 'B',
  email: 'a@b.co',
  phone: '+34 600 111 222',
  dob: { day: 1, month: 2, year: 1980 },
  address,
}

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue(null)
  headerMap.clear()
  update.mockResolvedValue({} as any)
  vi.mocked(retrieveAccountSnapshot).mockResolvedValue(SNAP)
})

function signIn() {
  mockAuth.mockResolvedValue({ user: { id: 'u1', email: 's@x.co' } } as any)
}

describe('no session', () => {
  it('every action refuses and touches nothing', async () => {
    const results = await Promise.all([
      startStripeOnboarding('company'),
      submitStripeBusinessProfile({ businessType: 'individual', individual: person }),
      submitStripeBankAccount({ token: 't' }),
      acceptStripeTerms(),
      refreshStripeStatus(),
      disconnectStripe(),
    ])
    for (const r of results) expect(r).toEqual({ status: 'error', errors: ['Not authenticated'] })
    expect(update).not.toHaveBeenCalled()
    expect(findUnique).not.toHaveBeenCalled()
  })
})

describe('Stripe-managed accounts (track 036)', () => {
  const managedResult = expect.objectContaining({ status: 'error', code: 'stripe_managed_account' })

  it('startStripeOnboarding passes the PartnerAccount prefill to createConnectedAccount', async () => {
    signIn()
    findUnique.mockResolvedValue({
      stripeConnectAccountId: null, country: 'ES', email: 'p@x.co', company: ' Acme SL ',
      phoneNumber: '+34 600 111 222', address: 'Calle 1', city: 'Palma', postalCode: '07001',
      websiteUrl: 'https://acme.example',
    } as any)
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_1' })
    await startStripeOnboarding('company')
    expect(createConnectedAccount).toHaveBeenCalledWith({
      partnerAccountId: 'u1', country: 'ES', email: 'p@x.co', businessType: 'company',
      displayName: 'Acme SL',
      company: {
        name: 'Acme SL', phone: '+34 600 111 222',
        address: { line1: 'Calle 1', city: 'Palma', postal_code: '07001', country: 'ES' },
      },
      url: 'https://acme.example',
    })
  })

  it('start omits an incomplete address instead of sending a half address', async () => {
    signIn()
    findUnique.mockResolvedValue({
      stripeConnectAccountId: null, country: 'ES', email: 'p@x.co', company: 'Acme',
      phoneNumber: '', address: 'Calle 1', city: null, postalCode: null, websiteUrl: null,
    } as any)
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_1' })
    await startStripeOnboarding('company')
    const input = vi.mocked(createConnectedAccount).mock.calls[0][0] as any
    expect(input.company).toEqual({ name: 'Acme' })
    expect(input.url).toBeUndefined()
  })

  it('submitStripeBusinessProfile returns the typed result, not the generic error', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(updateBusinessProfile).mockRejectedValue(new StripeManagedAccountError('details'))
    const res = await submitStripeBusinessProfile({
      businessType: 'individual',
      individual: { first_name: 'A', last_name: 'B', email: 'a@b.co', phone: '+34 600 111 222',
        dob: { day: 1, month: 2, year: 1980 }, address: { line1: 'x 1', city: 'Palma', postal_code: '07001', country: 'ES' } },
    })
    expect(res).toEqual(managedResult)
    expect(JSON.stringify(res)).not.toContain('went wrong')
    expect(update).not.toHaveBeenCalled()
  })

  it('submitStripeBankAccount returns the typed result', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1', country: 'ES' } as any)
    vi.mocked(attachExternalAccount).mockRejectedValue(new StripeManagedAccountError('details'))
    expect(await submitStripeBankAccount({ token: 'btok_1' })).toEqual(managedResult)
    expect(update).not.toHaveBeenCalled()
  })

  it('acceptStripeTerms returns the typed result and records no acceptance', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(acceptTos).mockRejectedValue(new StripeManagedAccountError('tos'))
    expect(await acceptStripeTerms()).toEqual(managedResult)
    expect(update).not.toHaveBeenCalled()
  })

  it('a non-managed failure is still the generic error', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(acceptTos).mockRejectedValue(new Error('boom'))
    const res = await acceptStripeTerms()
    expect(res).toMatchObject({ status: 'error' })
    expect((res as any).code).toBeUndefined()
  })
})

describe('startStripeOnboarding', () => {
  it('creates the account, stores id + connectedAt, persists columns and syncs', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: 'ES', email: 'p@x.co' } as any)
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_1' })
    const res = await startStripeOnboarding('company')
    expect(res.status).toBe('ok')
    expect(createConnectedAccount).toHaveBeenCalledWith({
      partnerAccountId: 'u1',
      country: 'ES',
      email: 'p@x.co',
      businessType: 'company',
    })
    const first = update.mock.calls[0][0].data as any
    expect(first.stripeConnectAccountId).toBe('acct_1')
    expect(first.stripeConnectConnectedAt).toBeInstanceOf(Date)
    expect(update.mock.calls[1][0].data).toMatchObject(EXPECTED_COLUMNS)
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })

  it('is idempotent: existing account is re-read, never re-created', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1', country: 'ES', email: 'p@x.co' } as any)
    const res = await startStripeOnboarding('company')
    expect(res.status).toBe('ok')
    expect(createConnectedAccount).not.toHaveBeenCalled()
    expect(retrieveAccountSnapshot).toHaveBeenCalledWith('acct_1')
  })

  it('requires a business country', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: null, email: 'p@x.co' } as any)
    const res = await startStripeOnboarding('individual')
    expect(res).toEqual({ status: 'error', errors: ['Set your business country in Account first'] })
    expect(createConnectedAccount).not.toHaveBeenCalled()
  })

  it('returns a generic error and hides Stripe details', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(retrieveAccountSnapshot).mockRejectedValue(new Error('sk_live_secret leaked'))
    const res = await startStripeOnboarding('company')
    expect(res.status).toBe('error')
    expect(JSON.stringify(res)).not.toContain('sk_live')
  })
})

describe('submitStripeBusinessProfile', () => {
  it('rejects an out-of-range date of birth without calling Stripe', async () => {
    signIn()
    const res = await submitStripeBusinessProfile({
      businessType: 'individual',
      individual: { ...person, dob: { day: 40, month: 13, year: 1980 } },
    })
    expect(res.status).toBe('error')
    expect(updateBusinessProfile).not.toHaveBeenCalled()
  })

  it('rejects empty names', async () => {
    signIn()
    const res = await submitStripeBusinessProfile({
      businessType: 'individual',
      individual: { ...person, first_name: ' ' },
    })
    expect(res.status).toBe('error')
  })

  it('requires a valid phone for an individual', async () => {
    signIn()
    for (const phone of ['', 'abc', '12']) {
      const res = await submitStripeBusinessProfile({
        businessType: 'individual',
        individual: { ...person, phone },
      })
      expect(res.status).toBe('error')
    }
    expect(updateBusinessProfile).not.toHaveBeenCalled()
  })

  const company = { name: 'Acme SL', tax_id: 'B123', phone: '+34 971 000 000', address }
  const rep = { ...person, title: 'Director', owner: true, percent_ownership: 100 }

  it('requires representative title and company phone', async () => {
    signIn()
    expect(
      (await submitStripeBusinessProfile({ businessType: 'company', company, representative: { ...rep, title: ' ' } }))
        .status,
    ).toBe('error')
    expect(
      (await submitStripeBusinessProfile({ businessType: 'company', company: { ...company, phone: '' }, representative: rep }))
        .status,
    ).toBe('error')
    expect(updateBusinessProfile).not.toHaveBeenCalled()
  })

  it('uppercases nationality and passes owners through; rejects more than 4 owners', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(updateBusinessProfile).mockResolvedValue(SNAP)
    const { phone: _p, ...ownerPerson } = person
    const res = await submitStripeBusinessProfile({
      businessType: 'company',
      company,
      representative: { ...rep, nationality: 'es' },
      owners: [{ ...ownerPerson, nationality: 'fi', percent_ownership: 30 }],
    })
    expect(res.status).toBe('ok')
    const sent = vi.mocked(updateBusinessProfile).mock.calls[0][1]
    expect(sent.representative?.nationality).toBe('ES')
    expect(sent.owners?.[0]).toMatchObject({ nationality: 'FI', percent_ownership: 30 })

    vi.mocked(updateBusinessProfile).mockClear()
    const tooMany = await submitStripeBusinessProfile({
      businessType: 'company',
      company,
      representative: rep,
      owners: Array.from({ length: 5 }, () => ownerPerson),
    })
    expect(tooMany.status).toBe('error')
    expect(updateBusinessProfile).not.toHaveBeenCalled()
  })

  it('requires an existing account', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null } as any)
    const res = await submitStripeBusinessProfile({ businessType: 'individual', individual: person })
    expect(res).toEqual({ status: 'error', errors: ['Start Stripe onboarding first'] })
  })

  it('defaults productDescription when no url, persists and syncs', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(updateBusinessProfile).mockResolvedValue(SNAP)
    const res = await submitStripeBusinessProfile({ businessType: 'individual', individual: person })
    expect(res.status).toBe('ok')
    expect(vi.mocked(updateBusinessProfile).mock.calls[0][1].productDescription).toContain('Sunbnb')
    expect(update.mock.calls[0][0].data).toMatchObject(EXPECTED_COLUMNS)
    expect(syncEffectiveProvider).toHaveBeenCalled()
  })
})

describe('submitStripeBankAccount', () => {
  it('normalises the IBAN (strip spaces, uppercase) and uses the account country', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1', country: 'ES' } as any)
    vi.mocked(attachExternalAccount).mockResolvedValue(SNAP)
    const res = await submitStripeBankAccount({ iban: 'es91 2100 0418 4502 0005 1332', accountHolderName: 'Acme' })
    expect(res.status).toBe('ok')
    expect(attachExternalAccount).toHaveBeenCalledWith('acct_1', {
      iban: 'ES9121000418450200051332',
      accountHolderName: 'Acme',
      country: 'ES',
      currency: 'eur',
    })
    expect(update).toHaveBeenCalled()
  })

  it('rejects a malformed IBAN', async () => {
    signIn()
    const res = await submitStripeBankAccount({ iban: '12', accountHolderName: 'Acme' })
    expect(res.status).toBe('error')
    expect(attachExternalAccount).not.toHaveBeenCalled()
  })

  it('passes a token through', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1', country: 'ES' } as any)
    vi.mocked(attachExternalAccount).mockResolvedValue(SNAP)
    await submitStripeBankAccount({ token: 'btok_1' })
    expect(attachExternalAccount).toHaveBeenCalledWith('acct_1', { token: 'btok_1' })
  })
})

describe('acceptStripeTerms', () => {
  it('records the first x-forwarded-for IP and user agent, stores acceptance time', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(acceptTos).mockResolvedValue(SNAP)
    headerMap.set('x-forwarded-for', '1.2.3.4, 10.0.0.1')
    headerMap.set('user-agent', 'UA/1')
    const res = await acceptStripeTerms()
    expect(res.status).toBe('ok')
    expect(acceptTos).toHaveBeenCalledWith('acct_1', {
      date: expect.any(Number),
      ip: '1.2.3.4',
      userAgent: 'UA/1',
    })
    const data = update.mock.calls[0][0].data as any
    expect(data.stripeConnectTosAcceptedAt).toBeInstanceOf(Date)
    expect(syncEffectiveProvider).toHaveBeenCalled()
  })

  it('falls back to 0.0.0.0 without proxy headers', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(acceptTos).mockResolvedValue(SNAP)
    await acceptStripeTerms()
    expect(vi.mocked(acceptTos).mock.calls[0][1].ip).toBe('0.0.0.0')
  })
})

describe('refreshStripeStatus', () => {
  it('errors when not started', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null } as any)
    expect((await refreshStripeStatus()).status).toBe('error')
  })

  it('persists columns and syncs', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    await refreshStripeStatus()
    expect(update.mock.calls[0][0].data).toMatchObject(EXPECTED_COLUMNS)
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })
})

describe('disconnectStripe', () => {
  it('clears every stripeConnect column and syncs, without calling Stripe', async () => {
    signIn()
    const res = await disconnectStripe()
    expect(res).toEqual({ status: 'ok' })
    expect(update.mock.calls[0][0].data).toEqual({
      stripeConnectAccountId: null,
      stripeConnectChargesEnabled: false,
      stripeConnectPayoutsEnabled: false,
      stripeConnectDetailsSubmitted: false,
      stripeConnectOnboardingStatus: null,
      stripeConnectRequirementsDue: [],
      stripeConnectTosAcceptedAt: null,
      stripeConnectConnectedAt: null,
    })
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
    expect(retrieveAccountSnapshot).not.toHaveBeenCalled()
  })
})

describe('startStripeOnboarding — onboarding matrix additions', () => {
  it('no email on the account falls back to the session email', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: 'ES', email: null } as any)
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_1' })
    await startStripeOnboarding('individual')
    expect(vi.mocked(createConnectedAccount).mock.calls[0][0]).toMatchObject({ email: 's@x.co' })
  })

  it('no email anywhere refuses without creating', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'u1' } } as any)
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: 'ES', email: '' } as any)
    expect(await startStripeOnboarding('company')).toEqual({ status: 'error', errors: ['An email address is required'] })
    expect(createConnectedAccount).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('no partner account refuses without creating', async () => {
    signIn()
    findUnique.mockResolvedValue(null)
    expect(await startStripeOnboarding('company')).toEqual({ status: 'error', errors: ['No partner account found'] })
    expect(createConnectedAccount).not.toHaveBeenCalled()
  })

  it('an invalid business type is refused before any DB read', async () => {
    signIn()
    expect(await startStripeOnboarding('partnership' as any)).toEqual({ status: 'error', errors: ['Invalid business type'] })
    expect(findUnique).not.toHaveBeenCalled()
    expect(createConnectedAccount).not.toHaveBeenCalled()
  })

  it('a double start creates exactly one Stripe account (second click sees the stored id)', async () => {
    signIn()
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_1' })
    findUnique.mockResolvedValueOnce({ stripeConnectAccountId: null, country: 'ES', email: 'p@x.co' } as any)
    await startStripeOnboarding('company')
    findUnique.mockResolvedValueOnce({ stripeConnectAccountId: 'acct_1', country: 'ES', email: 'p@x.co' } as any)
    await startStripeOnboarding('company')
    expect(createConnectedAccount).toHaveBeenCalledTimes(1)
  })

  it('a Stripe create failure persists nothing and does not sync', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: 'ES', email: 'p@x.co' } as any)
    vi.mocked(createConnectedAccount).mockRejectedValue(new Error('stripe 400'))
    const res = await startStripeOnboarding('company')
    expect(res.status).toBe('error')
    expect(update).not.toHaveBeenCalled()
    expect(syncEffectiveProvider).not.toHaveBeenCalled()
  })

  it('account created but snapshot read fails -> the id is already stored, so a retry resumes instead of re-creating', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: null, country: 'ES', email: 'p@x.co' } as any)
    vi.mocked(createConnectedAccount).mockResolvedValue({ accountId: 'acct_kept' })
    vi.mocked(retrieveAccountSnapshot).mockRejectedValueOnce(new Error('stripe 500'))
    const res = await startStripeOnboarding('company')
    expect(res.status).toBe('error')
    const data = update.mock.calls[0][0].data as any
    expect(data.stripeConnectAccountId).toBe('acct_kept')
    expect(data.stripeConnectConnectedAt).toBeInstanceOf(Date)

    // retry: the stored id is seen -> resume, no second create
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_kept', country: 'ES', email: 'p@x.co' } as any)
    expect((await startStripeOnboarding('company')).status).toBe('ok')
    expect(createConnectedAccount).toHaveBeenCalledTimes(1)
  })

  it('a stored id wins over a missing country (resume must not require country again)', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1', country: null, email: null } as any)
    expect((await startStripeOnboarding('company')).status).toBe('ok')
    expect(createConnectedAccount).not.toHaveBeenCalled()
  })
})

describe('Stripe status persistence per onboarding status', () => {
  it.each([
    ['not_started', false, false, false, ['business_profile.url']],
    ['in_progress', false, false, true, ['external_account']],
    ['pending_verification', false, false, true, []],
    ['restricted', false, false, true, ['x']],
    ['complete', true, true, true, []],
  ] as const)('refresh stores the %s snapshot columns', async (status, charges, payouts, details, due) => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(retrieveAccountSnapshot).mockResolvedValue({
      ...SNAP, status, chargesEnabled: charges, payoutsEnabled: payouts, detailsSubmitted: details,
      currentlyDue: [...due], pastDue: [], eventuallyDue: [],
    })
    const res = await refreshStripeStatus()
    expect(res.status).toBe('ok')
    expect(update.mock.calls[0][0].data).toMatchObject({
      stripeConnectChargesEnabled: charges,
      stripeConnectPayoutsEnabled: payouts,
      stripeConnectDetailsSubmitted: details,
      stripeConnectOnboardingStatus: status,
      stripeConnectRequirementsDue: due,
    })
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })

  it('a Stripe failure on refresh leaves the stored columns alone', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(retrieveAccountSnapshot).mockRejectedValue(new Error('stripe 500'))
    expect((await refreshStripeStatus()).status).toBe('error')
    expect(update).not.toHaveBeenCalled()
    expect(syncEffectiveProvider).not.toHaveBeenCalled()
  })

  it('requirementsDue merges currentlyDue and pastDue without duplicates', async () => {
    signIn()
    findUnique.mockResolvedValue({ stripeConnectAccountId: 'acct_1' } as any)
    vi.mocked(retrieveAccountSnapshot).mockResolvedValue({ ...SNAP, currentlyDue: ['a', 'b'], pastDue: ['b', 'c'] })
    await refreshStripeStatus()
    expect((update.mock.calls[0][0].data as any).stripeConnectRequirementsDue).toEqual(['a', 'b', 'c'])
  })
})

describe('disconnectStripe — selection follows to the other ready provider', () => {
  const READY_MOLLIE = { country: 'ES', mollieAccessToken: 'tok', mollieOnboardingStatus: 'completed' }
  const selectionWrites = () => update.mock.calls.filter((c) => 'paymentProvider' in (c[0] as any).data)

  it('selected Stripe + Mollie ready -> selection moves to Mollie, THEN the sites sync', async () => {
    signIn()
    findUnique.mockResolvedValue({ ...READY_MOLLIE, paymentProvider: 'stripe' } as any)
    expect(await disconnectStripe()).toEqual({ status: 'ok' })
    expect(selectionWrites()).toHaveLength(1)
    expect(selectionWrites()[0][0]).toEqual({ where: { userId: 'u1' }, data: { paymentProvider: 'mollie' } })
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
    expect(update.mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(syncEffectiveProvider).mock.invocationCallOrder[0])
  })

  it('selected Stripe, nothing else ready -> selection unchanged, sync still runs', async () => {
    signIn()
    findUnique.mockResolvedValue({ country: 'ES', paymentProvider: 'stripe', mollieAccessToken: 'tok', mollieOnboardingStatus: 'needs-data' } as any)
    await disconnectStripe()
    expect(selectionWrites()).toHaveLength(0)
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })

  it('disconnecting a NON-selected Stripe leaves the selection alone', async () => {
    signIn()
    findUnique.mockResolvedValue({ ...READY_MOLLIE, paymentProvider: 'mollie' } as any)
    await disconnectStripe()
    expect(selectionWrites()).toHaveLength(0)
  })
})
