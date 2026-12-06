#!/usr/bin/env node
// One-off (re-runnable) setup of the two REAL-TEST-MODE e2e partners (track 036, P1b / P1c).
//
//   set -a; source apps/partner/.env.local; set +a; node e2e/scripts/setup-provider-partners.mjs
//
// What it does, idempotently, in the LOCAL DEV database only:
//   - upserts the persistent Mollie and Stripe e2e partners (same shape as support/seed.ts);
//   - gives both a credentials password (generated once, kept in the gitignored
//     e2e/.env.e2e.local as E2E_PARTNER_PASSWORD — never printed);
//   - Stripe: creates a TEST connected account (Accounts v2, Stripe as losses collector — Stripe
//     refuses new platform-liable v1 accounts on this platform), prefills it with Stripe's
//     documented test-verification values and stores it on the partner
//     (E2E_STRIPE_CONNECT_ACCOUNT_ID in e2e/.env.e2e.local). With Stripe collecting requirements
//     the terms can only be accepted in Stripe's hosted onboarding: when that is still due the
//     script prints a one-time onboarding link — open it, "Use test phone number", "Use test
//     code", "Agree and submit", then re-run the script to store charges_enabled;
//   - Mollie: nothing provider-side. The OAuth grant needs a human: sign in to the partner app as
//     the Mollie e2e partner and connect at /account/payments. This script reports its state.
//
// Refuses a live Stripe key. Re-run after `sync-local-db.sh` (it nulls the Mollie tokens and may
// drop these rows); the Stripe account id in e2e/.env.e2e.local is re-attached, not re-created.

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('@prisma/client')
const { PrismaPg } = require('@prisma/adapter-pg')
const { hash } = require('bcryptjs')
const Stripe = require('stripe')

const E2E_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL_ENV = path.join(E2E_DIR, '.env.e2e.local')
const DEV_DATABASE_URL = 'postgres://postgres:sunbnb@localhost:5432/postgres'

// Keep in step with PARTNERS in support/seed.ts.
const PARTNERS = {
  mollie: {
    userId: 'ce2e0partner0mollie000001',
    email: 'mollie@partner.e2e.sunbnb.invalid',
    company: 'E2E Mollie Beach SL',
  },
  stripe: {
    userId: 'ce2e0partner0stripe000001',
    email: 'stripe@partner.e2e.sunbnb.invalid',
    company: 'E2E Stripe Beach SL',
  },
}

// ─── e2e/.env.e2e.local ──────────────────────────────────────────────────────

function readLocalEnv() {
  const out = {}
  if (!existsSync(LOCAL_ENV)) return out
  for (const raw of readFileSync(LOCAL_ENV, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return out
}

function writeLocalEnv(values) {
  const header =
    '# Gitignored. Written by e2e/scripts/setup-provider-partners.mjs — test values only.\n'
  const body = Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
  writeFileSync(LOCAL_ENV, `${header}${body}\n`, { mode: 0o600 })
}

// ─── partners ────────────────────────────────────────────────────────────────

async function upsertPartner(prisma, kind, passwordHash) {
  const p = PARTNERS[kind]
  const plan = await prisma.subscriptionPlan.findUnique({ where: { tier: 'PRO' } })
  if (!plan) throw new Error('No SubscriptionPlan row with tier PRO in the dev database.')
  await prisma.user.upsert({
    where: { id: p.userId },
    update: { password: passwordHash },
    create: { id: p.userId, email: p.email, name: `E2E ${kind} partner`, password: passwordHash },
  })
  await prisma.partnerAccount.upsert({
    where: { userId: p.userId },
    update: { isTestAccount: true, paymentProvider: kind },
    create: {
      userId: p.userId,
      firstName: 'E2E',
      lastName: kind,
      email: p.email,
      phoneNumber: '+34600000000',
      company: p.company,
      address: 'Paseo E2E 1',
      city: 'Málaga',
      postalCode: '29001',
      country: 'ES',
      businessId: 'ESB00000000',
      isTestAccount: true,
      paymentProvider: kind,
    },
  })
  await prisma.subscription.upsert({
    where: { partnerAccountId: p.userId },
    update: { planId: plan.id, status: 'ACTIVE' },
    create: { partnerAccountId: p.userId, planId: plan.id, status: 'ACTIVE' },
  })
  return p
}

// ─── Stripe test connected account ───────────────────────────────────────────

// Stripe's documented test-verification values (docs.stripe.com/connect/testing).
const ADDRESS = { line1: 'address_full_match', city: 'Málaga', postal_code: '29001', country: 'ES' }
const PERSON = {
  first_name: 'E2E',
  last_name: 'Representative',
  email: PARTNERS.stripe.email.replace('.invalid', '.example.com'),
  phone: '+34600000000',
  dob: { day: 1, month: 1, year: 1901 },
  address: ADDRESS,
  nationality: 'ES',
  id_number: '000000000',
}

function stripeClient() {
  const key = process.env.STRIPE_CONNECT_SECRET_KEY
  if (!key) throw new Error('STRIPE_CONNECT_SECRET_KEY is not set — source apps/partner/.env.local first.')
  if (!/^(sk|rk)_test_/.test(key)) throw new Error('STRIPE_CONNECT_SECRET_KEY is not a TEST key — refusing.')
  return new Stripe(key)
}

async function ensureStripeAccount(stripe, existingId) {
  if (existingId) {
    try {
      const a = await stripe.accounts.retrieve(existingId)
      if (!a.deleted) return a
    } catch {
      console.log(`  stored account ${existingId} is gone — creating a new one`)
    }
  }
  const p = PARTNERS.stripe
  // The product's own `createConnectedAccount` (v1, `losses.payments: 'application'`) is refused
  // by Stripe for this platform ("Use Accounts v2 and set losses_collector to stripe").
  const created = await stripe.v2.core.accounts.create({
    contact_email: PERSON.email,
    display_name: p.company,
    dashboard: 'none',
    identity: { country: 'es', entity_type: 'company' },
    configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
    defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'stripe' } },
    metadata: { partnerAccountId: p.userId, e2e: 'true' },
  })
  const account = await stripe.accounts.retrieve(created.id)
  console.log(`  created test connected account ${account.id}`)
  return account
}

async function completeStripeAccount(stripe, accountId) {
  await stripe.accounts.update(accountId, {
    business_type: 'company',
    company: {
      name: PARTNERS.stripe.company,
      tax_id: '000000000',
      phone: '+34600000000',
      address: ADDRESS,
    },
    business_profile: {
      mcc: '7999',
      url: 'https://accessible.stripe.com',
      product_description: 'E2E test venue (sunbed hire)',
      support_phone: '+34600000000',
    },
  })
  const persons = await stripe.accounts.listPersons(accountId, { limit: 10 })
  const relationship = {
    representative: true,
    executive: true,
    director: true,
    owner: true,
    percent_ownership: 100,
    title: 'CEO',
  }
  const rep = persons.data.find((x) => x.relationship?.representative)
  if (rep) await stripe.accounts.updatePerson(accountId, rep.id, { ...PERSON, relationship })
  else await stripe.accounts.createPerson(accountId, { ...PERSON, relationship })
  await stripe.accounts.update(accountId, {
    company: { owners_provided: true, directors_provided: true, executives_provided: true },
  })
  const account = await stripe.accounts.retrieve(accountId)
  if (!account.external_accounts?.data?.length) {
    await stripe.accounts.update(accountId, {
      external_account: {
        object: 'bank_account',
        country: 'ES',
        currency: 'eur',
        account_number: 'ES0700120345030000067890', // Stripe test IBAN
        account_holder_name: PARTNERS.stripe.company,
      },
    })
  }
}

function onboardingStatus(a) {
  const due = a.requirements?.currently_due ?? []
  const past = a.requirements?.past_due ?? []
  if (a.charges_enabled && a.payouts_enabled && due.length === 0) return 'complete'
  if ((a.requirements?.disabled_reason && !a.charges_enabled) || past.length > 0) return 'restricted'
  if (a.details_submitted && due.length === 0 && !a.charges_enabled) return 'pending_verification'
  return 'in_progress'
}

// ─── main ────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DEV_DATABASE_URL }) })

try {
  const env = readLocalEnv()
  if (!env.E2E_PARTNER_PASSWORD) {
    env.E2E_PARTNER_PASSWORD = `E2e-${randomBytes(9).toString('base64url')}7a`
    console.log('generated E2E_PARTNER_PASSWORD (see e2e/.env.e2e.local)')
  }
  const passwordHash = await hash(env.E2E_PARTNER_PASSWORD, 12)

  const mollie = await upsertPartner(prisma, 'mollie', passwordHash)
  const stripePartner = await upsertPartner(prisma, 'stripe', passwordHash)
  env.E2E_MOLLIE_PARTNER_USER_ID = mollie.userId
  writeLocalEnv(env)

  // Stripe
  console.log('stripe:')
  const stripe = stripeClient()
  const row = await prisma.partnerAccount.findUnique({ where: { userId: stripePartner.userId } })
  let account = await ensureStripeAccount(stripe, row.stripeConnectAccountId ?? env.E2E_STRIPE_CONNECT_ACCOUNT_ID)
  env.E2E_STRIPE_CONNECT_ACCOUNT_ID = account.id
  writeLocalEnv(env)
  // Once the hosted onboarding is submitted Stripe owns the details: the platform may no longer
  // write them (`oauth_not_supported`), so prefill only before that.
  if (!account.charges_enabled && !account.details_submitted) await completeStripeAccount(stripe, account.id)
  for (let i = 0; i < 20; i++) {
    account = await stripe.accounts.retrieve(account.id)
    if (account.charges_enabled && account.payouts_enabled) break
    if ((account.requirements?.currently_due ?? []).length > 0) break
    await new Promise((r) => setTimeout(r, 3000))
  }
  await prisma.partnerAccount.update({
    where: { userId: stripePartner.userId },
    data: {
      stripeConnectAccountId: account.id,
      stripeConnectChargesEnabled: !!account.charges_enabled,
      stripeConnectPayoutsEnabled: !!account.payouts_enabled,
      stripeConnectDetailsSubmitted: !!account.details_submitted,
      stripeConnectOnboardingStatus: onboardingStatus(account),
      stripeConnectRequirementsDue: [
        ...new Set([...(account.requirements?.currently_due ?? []), ...(account.requirements?.past_due ?? [])]),
      ],
      stripeConnectTosAcceptedAt: row.stripeConnectTosAcceptedAt ?? new Date(),
      stripeConnectConnectedAt: row.stripeConnectConnectedAt ?? new Date(),
    },
  })
  console.log(
    `  ${account.id}: charges=${account.charges_enabled} payouts=${account.payouts_enabled}` +
      ` status=${onboardingStatus(account)}`,
  )
  const due = account.requirements?.currently_due ?? []
  if (due.length) console.log(`  currently due: ${due.join(', ')}`)
  for (const e of account.requirements?.errors ?? []) console.log(`  error: ${e.requirement} — ${e.reason}`)
  if (account.requirements?.disabled_reason) console.log(`  disabled_reason: ${account.requirements.disabled_reason}`)
  if (due.some((d) => d.startsWith('tos_acceptance'))) {
    const link = await stripe.accountLinks.create({
      account: account.id,
      type: 'account_onboarding',
      refresh_url: 'https://local.sunbnb.app:3001/account/payments',
      return_url: 'https://local.sunbnb.app:3001/account/payments',
    })
    console.log(`  → accept the terms in Stripe's hosted onboarding, then re-run: ${link.url}`)
  }

  // Mollie
  const m = await prisma.partnerAccount.findUnique({ where: { userId: mollie.userId } })
  console.log('mollie:')
  console.log(
    `  ${mollie.email}: connected=${!!m.mollieRefreshToken} profile=${!!m.mollieProfileId}` +
      ` onboarding=${m.mollieOnboardingStatus ?? '—'}`,
  )
  if (!m.mollieRefreshToken) {
    console.log('  → sign in to the partner app as this user and connect Mollie at /account/payments')
  }
} finally {
  await prisma.$disconnect()
}
