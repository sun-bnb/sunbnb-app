/**
 * Stripe Connect account lifecycle (track 028 P3a; Stripe-managed risk since 2026-12, track 036).
 * SERVER-ONLY.
 *
 * NEW accounts are created through Accounts v2 with STRIPE as losses collector (Stripe refuses new
 * platform-liable v1 accounts for this platform), the platform stays fees collector, and there is no
 * Stripe dashboard. Stripe therefore collects requirements: the holder completes Stripe's embedded
 * `account_onboarding` component. The platform can only PREFILL (v1 update / persons) until the
 * holder submits it; after that Stripe answers `oauth_not_supported` -> `StripeManagedAccountError`.
 * LEGACY accounts (`requirement_collection: 'application'`) keep the own-form flow unchanged.
 * Consumer charges are DIRECT charges on the connected account (track 003) — see `checkout.ts`.
 */
import type Stripe from 'stripe'
import { getStripeConnectClient } from './client'

/** Responsibilities every NEW connected account is created with (Accounts v2 `defaults`). */
export const CONNECT_RESPONSIBILITIES = {
  fees_collector: 'application',
  losses_collector: 'stripe',
} as const

/** Who collects onboarding requirements: `stripe` (new, embedded onboarding) | `application` (legacy). */
export type RequirementCollection = 'stripe' | 'application'

const MANAGED_MESSAGE = 'Account details are managed by Stripe'

/**
 * The platform may not write this (ToS, or details after the holder submitted Stripe's onboarding).
 * Callers show the embedded onboarding component instead of a generic failure.
 */
export class StripeManagedAccountError extends Error {
  readonly code = 'stripe_managed_account'
  constructor(
    readonly reason: 'tos' | 'details',
    message = MANAGED_MESSAGE,
  ) {
    super(message)
    this.name = 'StripeManagedAccountError'
  }
}

export function isStripeManagedAccountError(e: unknown): e is StripeManagedAccountError {
  return e instanceof StripeManagedAccountError
}

function isStripePermissionError(e: unknown): boolean {
  const err = e as { code?: string; raw?: { code?: string }; message?: string } | null
  if (!err || typeof err !== 'object') return false
  return (
    err.code === 'oauth_not_supported' ||
    err.raw?.code === 'oauth_not_supported' ||
    /does not have the required permissions/i.test(err.message ?? '')
  )
}

async function mapManaged<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (isStripePermissionError(e)) throw new StripeManagedAccountError('details')
    throw e
  }
}

export type ConnectOnboardingStatus =
  | 'not_started'
  | 'in_progress'
  | 'pending_verification'
  | 'complete'
  | 'restricted'

export interface AccountSnapshot {
  accountId: string
  chargesEnabled: boolean
  payoutsEnabled: boolean
  detailsSubmitted: boolean
  currentlyDue: string[]
  eventuallyDue: string[]
  pastDue: string[]
  disabledReason: string | null
  errors: { requirement: string; reason: string }[]
  status: ConnectOnboardingStatus
  /** `stripe` = Stripe-managed (embedded onboarding only); `application` = legacy own forms. */
  requirementCollection: RequirementCollection
}

export interface CreateConnectedAccountInput {
  partnerAccountId: string
  country: string
  email: string
  businessType: 'company' | 'individual'
  /** Best-effort prefill (a failure never fails creation). */
  displayName?: string
  company?: { name?: string; phone?: string; address?: AddressInput }
  url?: string
}

export interface AddressInput {
  line1: string
  city: string
  postal_code: string
  country: string
}

export interface DobInput {
  day: number
  month: number
  year: number
}

export interface PersonBaseInput {
  first_name: string
  last_name: string
  email: string
  phone: string
  dob: DobInput
  address: AddressInput
  /** ISO-3166 alpha-2 nationality (required by Stripe for ES and other EU accounts). */
  nationality?: string
  id_number?: string
}

export interface BusinessProfileInput {
  businessType: 'company' | 'individual'
  company?: { name: string; tax_id?: string; phone?: string; address: AddressInput }
  individual?: PersonBaseInput
  representative?: PersonBaseInput & {
    title: string
    /** When true the representative is also a beneficial owner (relationship.owner). */
    owner?: boolean
    percent_ownership?: number
  }
  /** Additional beneficial owners (company only); matched to existing persons by email. */
  owners?: Array<{
    first_name: string
    last_name: string
    email: string
    dob: DobInput
    address: AddressInput
    nationality?: string
    percent_ownership?: number
  }>
  mcc?: string
  url?: string
  productDescription?: string
}

/** Merchant category code default: 7999 = recreation services (sunbed / equipment hire). */
const DEFAULT_MCC = '7999'

export function snapshotFromAccount(a: Stripe.Account): AccountSnapshot {
  const req = a.requirements
  const currentlyDue = req?.currently_due ?? []
  const eventuallyDue = req?.eventually_due ?? []
  const pastDue = req?.past_due ?? []
  const chargesEnabled = !!a.charges_enabled
  const payoutsEnabled = !!a.payouts_enabled
  const detailsSubmitted = !!a.details_submitted
  const disabledReason = req?.disabled_reason ?? null

  let status: ConnectOnboardingStatus
  if (chargesEnabled && payoutsEnabled && currentlyDue.length === 0) status = 'complete'
  else if ((disabledReason && !chargesEnabled) || pastDue.length > 0) status = 'restricted'
  else if (detailsSubmitted && currentlyDue.length === 0 && !chargesEnabled) status = 'pending_verification'
  else if (!detailsSubmitted && !a.business_type) status = 'not_started'
  else status = 'in_progress'

  return {
    accountId: a.id,
    chargesEnabled,
    payoutsEnabled,
    detailsSubmitted,
    currentlyDue,
    eventuallyDue,
    pastDue,
    disabledReason,
    errors: (req?.errors ?? []).map((e) => ({ requirement: e.requirement, reason: e.reason })),
    status,
    requirementCollection:
      a.controller?.requirement_collection === 'stripe' ? 'stripe' : 'application',
  }
}

export function snapshotToColumns(s: AccountSnapshot) {
  return {
    stripeConnectChargesEnabled: s.chargesEnabled,
    stripeConnectPayoutsEnabled: s.payoutsEnabled,
    stripeConnectDetailsSubmitted: s.detailsSubmitted,
    stripeConnectOnboardingStatus: s.status,
    stripeConnectRequirementsDue: Array.from(new Set([...s.currentlyDue, ...s.pastDue])),
  }
}

export async function retrieveAccountSnapshot(accountId: string): Promise<AccountSnapshot> {
  const account = await getStripeConnectClient().accounts.retrieve(accountId)
  return snapshotFromAccount(account)
}

export async function createConnectedAccount(
  input: CreateConnectedAccountInput,
): Promise<{ accountId: string }> {
  const stripe = getStripeConnectClient()
  const created = await stripe.v2.core.accounts.create({
    contact_email: input.email,
    display_name: input.displayName ?? input.company?.name ?? input.email,
    dashboard: 'none',
    identity: { country: input.country.toLowerCase(), entity_type: input.businessType },
    configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
    defaults: { responsibilities: CONNECT_RESPONSIBILITIES },
    metadata: { partnerAccountId: input.partnerAccountId },
  } as Stripe.V2.Core.AccountCreateParams)

  // Prefill is best-effort: the holder can always type it into Stripe's onboarding.
  if (input.company || input.url) {
    try {
      await stripe.accounts.update(created.id, {
        ...(input.company && input.businessType === 'company'
          ? {
              company: {
                ...(input.company.name ? { name: input.company.name } : {}),
                ...(input.company.phone ? { phone: input.company.phone } : {}),
                ...(input.company.address ? { address: input.company.address } : {}),
              },
            }
          : {}),
        ...(input.url ? { business_profile: { url: input.url } } : {}),
      })
    } catch {
      /* ignored on purpose */
    }
  }
  return { accountId: created.id }
}

export async function updateBusinessProfile(
  accountId: string,
  input: BusinessProfileInput,
): Promise<AccountSnapshot> {
  await mapManaged(() => writeBusinessProfile(accountId, input))
  return retrieveAccountSnapshot(accountId)
}

async function writeBusinessProfile(accountId: string, input: BusinessProfileInput): Promise<void> {
  const stripe = getStripeConnectClient()
  await stripe.accounts.update(accountId, {
    business_type: input.businessType,
    ...(input.businessType === 'company' && input.company ? { company: input.company } : {}),
    ...(input.businessType === 'individual' && input.individual ? { individual: input.individual } : {}),
    business_profile: {
      mcc: input.mcc ?? DEFAULT_MCC,
      ...(input.url ? { url: input.url } : {}),
      ...(input.productDescription ? { product_description: input.productDescription } : {}),
    },
  })

  if (input.businessType === 'company') {
    if (input.representative) {
      const { title, owner, percent_ownership, ...person } = input.representative
      const existing = await stripe.accounts.listPersons(accountId, {
        relationship: { representative: true },
        limit: 1,
      })
      const first = existing.data[0]
      const rel = {
        ...(title ? { title } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(percent_ownership !== undefined ? { percent_ownership } : {}),
      }
      if (first) {
        await stripe.accounts.updatePerson(accountId, first.id, { ...person, relationship: rel })
      } else {
        await stripe.accounts.createPerson(accountId, {
          ...person,
          relationship: { representative: true, executive: true, ...rel },
        })
      }
    }

    for (const o of input.owners ?? []) {
      const { percent_ownership, ...person } = o
      const relationship = {
        owner: true,
        ...(percent_ownership !== undefined ? { percent_ownership } : {}),
      }
      const list = await stripe.accounts.listPersons(accountId, { limit: 100 })
      const match = list.data.find((p) => p.email && p.email.toLowerCase() === o.email.toLowerCase())
      if (match) await stripe.accounts.updatePerson(accountId, match.id, { ...person, relationship })
      else await stripe.accounts.createPerson(accountId, { ...person, relationship })
    }

    if (input.representative) {
      await stripe.accounts.update(accountId, {
        company: { owners_provided: true, directors_provided: true, executives_provided: true },
      })
    }
  }
}

export async function attachExternalAccount(
  accountId: string,
  ext: { token: string } | { iban: string; accountHolderName: string; country: string; currency: 'eur' },
): Promise<AccountSnapshot> {
  const external_account =
    'token' in ext
      ? ext.token
      : {
          object: 'bank_account' as const,
          country: ext.country,
          currency: ext.currency,
          account_number: ext.iban,
          account_holder_name: ext.accountHolderName,
        }
  await mapManaged(() => getStripeConnectClient().accounts.update(accountId, { external_account }))
  return retrieveAccountSnapshot(accountId)
}

export async function acceptTos(
  accountId: string,
  tos: { date: number; ip: string; userAgent: string },
): Promise<AccountSnapshot> {
  // Stripe-managed accounts: Stripe's onboarding records the acceptance; never call Stripe.
  const current = await retrieveAccountSnapshot(accountId)
  if (current.requirementCollection === 'stripe') throw new StripeManagedAccountError('tos')
  await getStripeConnectClient().accounts.update(accountId, {
    tos_acceptance: { date: tos.date, ip: tos.ip, user_agent: tos.userAgent },
  })
  return retrieveAccountSnapshot(accountId)
}

/**
 * Embedded-component session. `disable_stripe_user_authentication` is only valid where the platform
 * owns requirement collection (legacy accounts) — Stripe refuses it otherwise. Pass `kind` (e.g. from
 * a snapshot you already hold) to skip the extra `accounts.retrieve`; omitted -> we retrieve.
 */
export async function createAccountSession(
  accountId: string,
  kind?: RequirementCollection,
): Promise<{ clientSecret: string }> {
  const collection = kind ?? (await retrieveAccountSnapshot(accountId)).requirementCollection
  const legacy = collection === 'application'
  const noAuth = legacy ? { disable_stripe_user_authentication: true } : {}
  const session = await getStripeConnectClient().accountSessions.create({
    account: accountId,
    components: {
      account_onboarding: { enabled: true, features: { external_account_collection: true } },
      account_management: {
        enabled: true,
        features: { external_account_collection: true, ...noAuth },
      },
      payouts: {
        enabled: true,
        features: {
          ...noAuth,
          instant_payouts: false,
          standard_payouts: true,
          edit_payout_schedule: true,
          external_account_collection: true,
        },
      },
      payments: {
        enabled: true,
        features: { refund_management: false, dispute_management: true, capture_payments: false },
      },
      balances: {
        enabled: true,
        features: {
          ...noAuth,
          instant_payouts: false,
          standard_payouts: true,
          edit_payout_schedule: true,
          external_account_collection: true,
        },
      },
      notification_banner: {
        enabled: true,
        features: { ...noAuth, external_account_collection: true },
      },
    },
  })
  return { clientSecret: session.client_secret }
}
