import { readFileSync } from 'fs'
import path from 'path'
import { hash } from 'bcryptjs'
import { prisma } from './prisma'
import { e2eId } from './ids'
import { E2E_DIR } from './env'
import { E2E_VAT, PARTNERS } from './seed'

// Fresh partners for the onboarding run (track 036 O3/O4). One PER TEST: a `ce2e…` User (bcrypt
// password, so the credentials login works) + PartnerAccount in a chosen country + a PRO
// Subscription, optionally with a venue and a pre-connected provider. NEVER the four persistent
// rail partners; the sweep deletes these by id (support/sweep.ts).

export const PARTNER_EMAIL_DOMAIN = 'onboarding.e2e.sunbnb.invalid'
/** Meets the credentials policy; every fresh onboarding partner uses it. */
export const ONBOARDING_PASSWORD = 'E2e-Passw0rd'

export interface OnboardingPartner {
  userId: string
  email: string
  password: string
  /** The venue seeded under the partner, when asked for. */
  siteId: string | null
}

/** Columns of a pre-connected provider, so a test can start from "Mollie connected", "Stripe ready" etc. */
export type SeededProvider = 'viva-verified' | 'viva-pending' | 'mollie-connected' | 'stripe-ready'

const PROVIDER_COLUMNS: Record<SeededProvider, () => Record<string, unknown>> = {
  // Viva is parked (2026-12-08): kept only so a test can seed a partner that STORED Viva before.
  'viva-verified': () => ({
    vivaAccountId: 'e2e-onb-viva-account',
    vivaMerchantId: 'e2e-onb-viva-merchant',
    vivaVerificationStatus: 'verified',
    vivaConnectedAt: new Date(),
  }),
  'viva-pending': () => ({
    vivaAccountId: 'e2e-onb-viva-account',
    vivaVerificationStatus: 'pending',
    vivaConnectedAt: new Date(),
  }),
  // Fake tokens: only the fake Mollie (or nobody) ever sees them; the expiry is in the future.
  'mollie-connected': () => ({
    mollieAccessToken: 'access_e2eseed_1',
    mollieRefreshToken: 'refresh_e2eseed_1',
    mollieTokenExpiresAt: new Date(Date.now() + 3_600_000),
    mollieProfileId: 'pfl_e2eseed01',
    mollieOnboardingStatus: 'completed',
  }),
  // A READY Stripe connection by columns alone (readiness reads the DB: charges enabled). The
  // account id is a made-up one (unique per partner — the column is `@unique`); nothing calls Stripe
  // for it because the onboarding status is already 'complete'. Never use it where Stripe is asked.
  'stripe-ready': () => ({
    stripeConnectAccountId: `acct_e2eonb${e2eId().slice(-12)}`,
    stripeConnectChargesEnabled: true,
    stripeConnectPayoutsEnabled: true,
    stripeConnectDetailsSubmitted: true,
    stripeConnectOnboardingStatus: 'complete',
    stripeConnectConnectedAt: new Date(),
  }),
}

export interface SeedOnboardingPartnerInput {
  country: string | null
  /** Provider columns to pre-connect (several allowed). */
  connected?: SeededProvider[]
  /** `PartnerAccount.paymentProvider` = the SELECTED provider (null = legacy default → mollie). */
  selected?: 'mollie' | 'viva' | 'stripe' | null
  /** Seed one active venue under the partner with this EFFECTIVE `Site.paymentProvider`. */
  site?: 'mollie' | 'viva' | 'stripe'
}

export async function seedOnboardingPartner(input: SeedOnboardingPartnerInput): Promise<OnboardingPartner> {
  const plan = await prisma.subscriptionPlan.findUnique({ where: { tier: 'PRO' } })
  if (!plan) throw new Error('No SubscriptionPlan row with tier PRO in the dev database — seed the plans first.')

  const userId = e2eId()
  const email = `${userId.slice(4)}@${PARTNER_EMAIL_DOMAIN}`
  await prisma.user.create({
    data: { id: userId, email, name: 'E2E onboarding partner', password: await hash(ONBOARDING_PASSWORD, 4) },
  })
  await prisma.partnerAccount.create({
    data: {
      userId,
      firstName: 'E2E',
      lastName: 'Onboarding',
      email,
      phoneNumber: '+34600000000',
      company: 'E2E Onboarding Beach SL',
      address: 'Paseo E2E 1',
      city: 'Málaga',
      postalCode: '29001',
      country: input.country,
      businessId: 'ESB00000000',
      isTestAccount: true,
      ...(input.selected !== undefined ? { paymentProvider: input.selected } : {}),
      ...Object.assign({}, ...(input.connected ?? []).map((k) => PROVIDER_COLUMNS[k]())),
    },
  })
  await prisma.subscription.create({ data: { partnerAccountId: userId, planId: plan.id, status: 'ACTIVE' } })

  let siteId: string | null = null
  if (input.site) {
    siteId = e2eId()
    await prisma.site.create({
      data: {
        id: siteId,
        userId,
        name: `E2E Onboarding Beach ${siteId.slice(-5)}`,
        locationLat: '36.7213',
        locationLng: '-4.4214',
        status: 'active',
        timeZone: 'Europe/Madrid',
        type: 'unpaid',
        vat: E2E_VAT,
        paymentProvider: input.site,
      },
    })
  }
  return { userId, email, password: ONBOARDING_PASSWORD, siteId }
}

/** The persistent Stripe partner's login, read from the gitignored e2e/.env.e2e.local (never printed). */
export function persistentStripePartnerLogin(): { email: string; password: string } | null {
  return persistentPartnerLogin('stripe')
}

/** A persistent rail partner's login (all share E2E_PARTNER_PASSWORD), from the gitignored e2e/.env.e2e.local. */
export function persistentPartnerLogin(kind: 'mollie' | 'stripe'): { email: string; password: string } | null {
  let text = ''
  try {
    text = readFileSync(path.join(E2E_DIR, '.env.e2e.local'), 'utf8')
  } catch {
    return null
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('E2E_PARTNER_PASSWORD=')) {
      const password = line.slice('E2E_PARTNER_PASSWORD='.length).trim().replace(/^["']|["']$/g, '')
      return password ? { email: PARTNERS[kind].email, password } : null
    }
  }
  return null
}

/** The PartnerAccount row of an onboarding partner (provider columns, for the specs' assertions). */
export async function partnerRow(userId: string) {
  return prisma.partnerAccount.findUniqueOrThrow({ where: { userId } })
}

/** The effective providers of the partner's venues. */
export async function siteProviders(userId: string): Promise<string[]> {
  const sites = await prisma.site.findMany({ where: { userId }, select: { paymentProvider: true } })
  return sites.map((s) => s.paymentProvider)
}

/** One variable of apps/partner/.env.local (value never logged); '' when absent. */
export function partnerEnvValue(name: string): string {
  let text = ''
  try {
    text = readFileSync(path.join(E2E_DIR, '..', 'apps', 'partner', '.env.local'), 'utf8')
  } catch {
    return ''
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '')
    if (line.startsWith(`${name}=`)) return line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '')
  }
  return ''
}
