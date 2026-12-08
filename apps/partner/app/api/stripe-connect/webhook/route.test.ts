import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

import { POST } from './route'
import prisma from '@repo/data/PrismaCient'
import { getStripeConnectClient } from '@repo/data/stripe'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'

const constructEvent = vi.fn()
const retrieve = vi.fn()
const findUnique = vi.mocked(prisma.partnerAccount.findUnique)
const update = vi.mocked(prisma.partnerAccount.update)

function req(sig: string | null = 'sig') {
  const headers: Record<string, string> = {}
  if (sig) headers['stripe-signature'] = sig
  return new NextRequest('http://localhost/api/stripe-connect/webhook', { method: 'POST', body: '{}', headers })
}

const account = {
  id: 'acct_1',
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  business_type: 'company',
  requirements: { currently_due: [], eventually_due: [], past_due: [], errors: [] },
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.STRIPE_CONNECT_ACCOUNT_WEBHOOK_SECRET = 'whsec_x'
  vi.mocked(getStripeConnectClient).mockReturnValue({
    webhooks: { constructEvent },
    accounts: { retrieve },
  } as any)
  update.mockResolvedValue({} as any)
})
afterEach(() => {
  delete process.env.STRIPE_CONNECT_ACCOUNT_WEBHOOK_SECRET
})

describe('POST /api/stripe-connect/webhook', () => {
  it('503 when the secret is not configured', async () => {
    delete process.env.STRIPE_CONNECT_ACCOUNT_WEBHOOK_SECRET
    expect((await POST(req())).status).toBe(503)
  })

  it('400 on missing or invalid signature', async () => {
    expect((await POST(req(null))).status).toBe(400)
    constructEvent.mockImplementation(() => {
      throw new Error('bad')
    })
    expect((await POST(req())).status).toBe(400)
    expect(update).not.toHaveBeenCalled()
  })

  it('account.updated persists the snapshot columns and syncs the provider', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_1', data: { object: account } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockResolvedValue(account)
    const res = await POST(req())
    expect(res.status).toBe(200)
    expect(retrieve).toHaveBeenCalledWith('acct_1')
    expect(findUnique.mock.calls[0][0].where).toEqual({ stripeConnectAccountId: 'acct_1' })
    expect(update).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: expect.objectContaining({
        stripeConnectChargesEnabled: true,
        stripeConnectPayoutsEnabled: true,
        stripeConnectOnboardingStatus: 'complete',
      }),
    })
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })

  it('a restriction (charges disabled) syncs the sites but never touches the partner\'s SELECTION', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_1', data: { object: account } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockResolvedValue({
      ...account,
      charges_enabled: false,
      requirements: { currently_due: ['x'], eventually_due: [], past_due: ['x'], errors: [], disabled_reason: 'requirements.past_due' },
    })
    expect((await POST(req())).status).toBe(200)
    expect(update).toHaveBeenCalledTimes(1)
    const data = update.mock.calls[0][0].data as Record<string, unknown>
    expect(data.stripeConnectChargesEnabled).toBe(false)
    expect(data).not.toHaveProperty('paymentProvider') // only the effective provider may fall back
    expect(syncEffectiveProvider).toHaveBeenCalledWith('u1')
  })

  it('capability.updated re-retrieves the account', async () => {
    constructEvent.mockReturnValue({ type: 'capability.updated', account: 'acct_1', data: { object: { id: 'card_payments' } } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockResolvedValue(account)
    expect((await POST(req())).status).toBe(200)
    expect(retrieve).toHaveBeenCalledWith('acct_1')
    expect(update).toHaveBeenCalled()
  })

  it('200 and no write for an unknown account', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', data: { object: account } })
    findUnique.mockResolvedValue(null)
    expect((await POST(req())).status).toBe(200)
    expect(update).not.toHaveBeenCalled()
  })

  it('200 for other event types without touching the DB', async () => {
    constructEvent.mockReturnValue({ type: 'charge.succeeded', data: { object: {} } })
    expect((await POST(req())).status).toBe(200)
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('500 when the handler fails so Stripe retries', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_1', data: { object: account } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockResolvedValue(account)
    update.mockRejectedValue(new Error('db'))
    expect((await POST(req())).status).toBe(500)
  })
})

// ── L2: one account walked through its onboarding lifecycle ───────────────────

describe('account.updated lifecycle (one account, successive events)', () => {
  const base = { id: 'acct_1', business_type: 'company', charges_enabled: false, payouts_enabled: false, details_submitted: false }
  const stages = {
    requirementsDue: {
      ...base,
      requirements: { currently_due: ['company.tax_id'], eventually_due: [], past_due: [], errors: [] },
    },
    pendingVerification: {
      ...base,
      details_submitted: true,
      requirements: { currently_due: [], eventually_due: [], past_due: [], errors: [] },
    },
    enabled: { ...base, charges_enabled: true, payouts_enabled: true, details_submitted: true,
      requirements: { currently_due: [], eventually_due: [], past_due: [], errors: [] } },
    restricted: {
      ...base, details_submitted: true,
      requirements: { currently_due: ['external_account'], eventually_due: [], past_due: ['external_account'], disabled_reason: 'requirements.past_due', errors: [] },
    },
  }

  // `obj` is the account's LIVE state at handling time (what accounts.retrieve returns);
  // the event payload is deliberately a different, stale-looking object.
  async function deliver(obj: object, payload: object = obj) {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_1', created: 1, data: { object: payload } })
    retrieve.mockResolvedValue(obj)
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    return POST(req())
  }
  const lastData = () => update.mock.calls[update.mock.calls.length - 1][0].data as any

  it('requirements due -> pending verification -> enabled -> restricted, persisting each and syncing each time', async () => {
    await deliver(stages.requirementsDue)
    expect(lastData()).toMatchObject({
      stripeConnectOnboardingStatus: 'in_progress',
      stripeConnectChargesEnabled: false,
      stripeConnectDetailsSubmitted: false,
      stripeConnectRequirementsDue: ['company.tax_id'],
    })

    await deliver(stages.pendingVerification)
    expect(lastData()).toMatchObject({
      stripeConnectOnboardingStatus: 'pending_verification',
      stripeConnectDetailsSubmitted: true,
      stripeConnectChargesEnabled: false,
      stripeConnectRequirementsDue: [],
    })

    await deliver(stages.enabled)
    expect(lastData()).toMatchObject({
      stripeConnectOnboardingStatus: 'complete',
      stripeConnectChargesEnabled: true,
      stripeConnectPayoutsEnabled: true,
      stripeConnectRequirementsDue: [],
    })

    await deliver(stages.restricted)
    expect(lastData()).toMatchObject({
      stripeConnectOnboardingStatus: 'restricted',
      stripeConnectRequirementsDue: ['external_account'],
    })

    expect(update).toHaveBeenCalledTimes(4)
    expect(vi.mocked(syncEffectiveProvider)).toHaveBeenCalledTimes(4)
    for (const call of vi.mocked(syncEffectiveProvider).mock.calls) expect(call[0]).toBe('u1')
  })

  it('a restriction after completion writes the lost charge capability (charges flip back to false)', async () => {
    await deliver(stages.enabled)
    await deliver({ ...stages.restricted, charges_enabled: false })
    expect(lastData()).toMatchObject({ stripeConnectChargesEnabled: false, stripeConnectOnboardingStatus: 'restricted' })
  })

  it('a replayed event is idempotent: same columns written, nothing but the same state results', async () => {
    await deliver(stages.enabled)
    const first = lastData()
    const res = await deliver(stages.enabled)
    expect(res.status).toBe(200)
    expect(lastData()).toEqual(first)
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('the write is only ever the five snapshot columns (never ids or connectedAt)', async () => {
    await deliver(stages.enabled)
    expect(Object.keys(lastData()).sort()).toEqual([
      'stripeConnectChargesEnabled', 'stripeConnectDetailsSubmitted', 'stripeConnectOnboardingStatus',
      'stripeConnectPayoutsEnabled', 'stripeConnectRequirementsDue',
    ])
  })

  it('a late-delivered OLDER account.updated never regresses a complete account (live state wins)', async () => {
    await deliver(stages.enabled)
    // stale payload says pending, but the live account is still complete
    const res = await deliver(stages.enabled, stages.pendingVerification)
    expect(res.status).toBe(200)
    expect(lastData()).toMatchObject({ stripeConnectOnboardingStatus: 'complete', stripeConnectChargesEnabled: true })
  })

  it('a failed live retrieve answers 500 (Stripe retries) and writes nothing from the stale payload', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_1', data: { object: stages.pendingVerification } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockRejectedValue(new Error('stripe down'))
    expect((await POST(req())).status).toBe(500)
    expect(update).not.toHaveBeenCalled()
  })

  it('capability.updated is immune to stale payloads: it re-retrieves the live account', async () => {
    constructEvent.mockReturnValue({ type: 'capability.updated', account: 'acct_1', created: 0, data: { object: { id: 'card_payments' } } })
    findUnique.mockResolvedValue({ userId: 'u1' } as any)
    retrieve.mockResolvedValue(stages.enabled)
    await POST(req())
    expect(lastData().stripeConnectOnboardingStatus).toBe('complete')
  })

  it('a failing provider sync does not fail the delivery', async () => {
    vi.mocked(syncEffectiveProvider).mockRejectedValueOnce(new Error('sync down'))
    expect((await deliver(stages.enabled)).status).toBe(200)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('an unknown account writes nothing and never syncs (account ids are matched, not trusted)', async () => {
    constructEvent.mockReturnValue({ type: 'account.updated', account: 'acct_other', data: { object: { ...stages.enabled, id: 'acct_other' } } })
    findUnique.mockResolvedValue(null)
    const res = await POST(req())
    expect(await res.json()).toEqual({ received: true, ignored: true })
    expect(update).not.toHaveBeenCalled()
    expect(vi.mocked(syncEffectiveProvider)).not.toHaveBeenCalled()
  })
})
