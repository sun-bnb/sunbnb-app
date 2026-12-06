#!/usr/bin/env node
// Provider contract check (track 036 onboarding plan, L4): API-only, no browser, no dev servers.
//
//   set -a; source apps/partner/.env.local; set +a; node e2e/scripts/provider-contract-check.mjs [--only=stripe|mollie]
//   (or: npm run e2e:contract -w @repo/e2e)
//
// Talks only to provider TEST APIs and the local dev DB. One PASS / FAIL / INFO / SKIP line per
// check; exit code 1 when any check fails. Keys and tokens are never printed.
//
//   stripe  1. create a connected account with EXACTLY what `createConnectedAccount` sends
//              (packages/data/src/stripe/connect.ts — keep MIRROR below in step), read it back,
//              account sessions (onboarding accepted; `disable_stripe_user_authentication` refused),
//              the OLD v1 shape still refused (INFO); the account is deleted in a `finally`.
//           2. the e2e partner's persistent account is healthy.
//   mollie  3. the e2e partner's connection: token (refreshed + written back like the product's
//              getValidMollieToken), profile, onboarding, methods, a test-mode payment with an
//              applicationFee.
//   viva    4. skipped (stub only).

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const E2E_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL_ENV = path.join(E2E_DIR, '.env.e2e.local')
const DEV_DATABASE_URL = 'postgres://postgres:sunbnb@localhost:5432/postgres'
const MOLLIE_PARTNER = 'ce2e0partner0mollie000001'
// Never touched by this script (the founder's own test account).
const PROTECTED_ACCOUNT = 'acct_1UjfFbRA4srlw18v'

// MIRROR of packages/data/src/stripe/connect.ts (CONNECT_RESPONSIBILITIES, createConnectedAccount).
const CONNECT_RESPONSIBILITIES = { fees_collector: 'application', losses_collector: 'stripe' }

const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice(7)
if (onlyArg && !['stripe', 'mollie'].includes(onlyArg)) {
  console.error('--only must be stripe or mollie')
  process.exit(2)
}
const want = (p) => !onlyArg || onlyArg === p

let failures = 0
const pass = (name, detail = '') => console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`)
const info = (name, detail) => console.log(`INFO ${name} — ${detail}`)
const fail = (name, err) => {
  failures++
  const msg = typeof err === 'string' ? err : (err?.raw?.message ?? err?.message ?? String(err))
  console.log(`FAIL ${name} — ${mask(msg)}`)
}
/** Defensive: strip anything key/token shaped from a provider message before printing. */
const mask = (s) => String(s).replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_***').replace(/\b(access|refresh)_[A-Za-z0-9]{10,}/g, '$1_***')

/** Run one named assertion; a throw is a FAIL carrying the provider's own message. */
async function check(name, fn) {
  try {
    const detail = await fn()
    pass(name, detail ?? '')
    return true
  } catch (e) {
    fail(name, e)
    return false
  }
}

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

// ─── Stripe ──────────────────────────────────────────────────────────────────

function stripeClient() {
  const key = process.env.STRIPE_CONNECT_SECRET_KEY
  if (!key) throw new Error('STRIPE_CONNECT_SECRET_KEY is not set — source apps/partner/.env.local first.')
  if (!/^(sk|rk)_test_/.test(key)) throw new Error('STRIPE_CONNECT_SECRET_KEY is not a TEST key — refusing.')
  const Stripe = require('stripe')
  return new Stripe(key)
}

async function stripeAccountContract(stripe) {
  let accountId = null
  try {
    const created = await (async () => {
      try {
        const a = await stripe.v2.core.accounts.create({
          contact_email: 'contract-check@e2e.sunbnb.invalid',
          display_name: 'E2E contract check',
          dashboard: 'none',
          identity: { country: 'es', entity_type: 'company' },
          configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
          defaults: { responsibilities: CONNECT_RESPONSIBILITIES },
          metadata: { partnerAccountId: 'ce2e0contract0check00001', e2e: 'true' },
        })
        accountId = a.id
        return a
      } catch (e) {
        fail('stripe account creation (v2, losses_collector=stripe)', e)
        return null
      }
    })()
    if (!created) return
    if (accountId === PROTECTED_ACCOUNT) throw new Error('refusing to operate on the protected account')
    pass('stripe account creation (v2, losses_collector=stripe)', accountId)

    await check('stripe v1 read-back: requirement_collection=stripe, fees.payer=application', async () => {
      const a = await stripe.accounts.retrieve(accountId)
      const c = a.controller ?? {}
      if (c.requirement_collection !== 'stripe') throw new Error(`controller.requirement_collection is ${c.requirement_collection}`)
      if (c.fees?.payer !== 'application') throw new Error(`controller.fees.payer is ${c.fees?.payer}`)
    })

    await check('stripe account session: account_onboarding accepted', async () => {
      const s = await stripe.accountSessions.create({
        account: accountId,
        components: { account_onboarding: { enabled: true, features: { external_account_collection: true } } },
      })
      if (!s.client_secret) throw new Error('no client_secret in the answer')
    })

    // The product's branch (createAccountSession) only sends the flag for legacy accounts, because
    // Stripe refuses it where Stripe collects requirements.
    try {
      await stripe.accountSessions.create({
        account: accountId,
        components: {
          account_onboarding: {
            enabled: true,
            features: { external_account_collection: true, disable_stripe_user_authentication: true },
          },
        },
      })
      fail('stripe account session: disable_stripe_user_authentication refused', 'Stripe ACCEPTED it — createAccountSession’s legacy-only branch is no longer needed')
    } catch (e) {
      pass('stripe account session: disable_stripe_user_authentication refused', e?.raw?.message ?? e?.message)
    }
  } catch (e) {
    fail('stripe account contract', e)
  } finally {
    if (accountId && accountId !== PROTECTED_ACCOUNT) {
      try {
        await stripe.accounts.del(accountId)
      } catch (e) {
        fail(`stripe cleanup of ${accountId}`, e)
      }
    }
  }
}

async function stripeOldShape(stripe) {
  let id = null
  try {
    const a = await stripe.accounts.create({
      country: 'ES',
      email: 'contract-check-old@e2e.sunbnb.invalid',
      controller: {
        fees: { payer: 'application' },
        losses: { payments: 'application' },
        requirement_collection: 'application',
        stripe_dashboard: { type: 'none' },
      },
      capabilities: { card_payments: { requested: true } },
    })
    id = a.id
    info('stripe old v1 shape (losses=application)', 'Stripe now ACCEPTS the old platform-liable shape — the account was deleted; the product could revert')
  } catch (e) {
    info('stripe old v1 shape (losses=application)', `still refused: ${mask(e?.raw?.message ?? e?.message)}`)
  } finally {
    if (id && id !== PROTECTED_ACCOUNT) await stripe.accounts.del(id).catch(() => {})
  }
}

async function stripePartnerHealthy(stripe) {
  await check("stripe e2e partner's account is healthy", async () => {
    const id = readLocalEnv().E2E_STRIPE_CONNECT_ACCOUNT_ID
    if (!id) throw new Error('E2E_STRIPE_CONNECT_ACCOUNT_ID missing in e2e/.env.e2e.local — run e2e/scripts/setup-provider-partners.mjs')
    const a = await stripe.accounts.retrieve(id)
    const due = a.requirements?.currently_due ?? []
    const problems = []
    if (!a.charges_enabled) problems.push('charges_enabled=false')
    if (!a.payouts_enabled) problems.push('payouts_enabled=false')
    if (due.length) problems.push(`currently_due: ${due.join(', ')}`)
    if (problems.length) throw new Error(`${id}: ${problems.join('; ')}`)
    return id
  })
}

// ─── Mollie ──────────────────────────────────────────────────────────────────

const MOLLIE_API = 'https://api.mollie.com/v2'

/** Same behaviour as packages/data/src/mollie-tokens.ts: trust the stored expiry (120 s buffer), refresh and write back the rotated pair. */
async function mollieToken(prisma) {
  const acct = await prisma.partnerAccount.findUnique({
    where: { userId: MOLLIE_PARTNER },
    select: { mollieAccessToken: true, mollieRefreshToken: true, mollieTokenExpiresAt: true },
  })
  if (!acct?.mollieAccessToken) throw new Error('the Mollie e2e partner is not connected — connect it at /account/payments (see setup-provider-partners.mjs)')
  const fresh = !acct.mollieTokenExpiresAt || Date.now() < acct.mollieTokenExpiresAt.getTime() - 120_000
  if (fresh) return { token: acct.mollieAccessToken, how: 'stored token fresh' }
  if (!acct.mollieRefreshToken) throw new Error('Mollie token expired and no refresh token is stored — reconnect the partner')
  const { MOLLIE_CLIENT_ID: id, MOLLIE_CLIENT_SECRET: secret } = process.env
  if (!id || !secret) throw new Error('MOLLIE_CLIENT_ID / MOLLIE_CLIENT_SECRET are not set — source apps/partner/.env.local first')
  const res = await fetch('https://api.mollie.com/oauth2/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: acct.mollieRefreshToken, client_id: id, client_secret: secret }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`token refresh refused: HTTP ${res.status} ${body.error ?? ''} ${body.error_description ?? ''}`.trim())
  await prisma.partnerAccount.update({
    where: { userId: MOLLIE_PARTNER },
    data: {
      mollieAccessToken: body.access_token,
      mollieRefreshToken: body.refresh_token,
      mollieTokenExpiresAt: typeof body.expires_in === 'number' ? new Date(Date.now() + body.expires_in * 1000) : null,
    },
  })
  return { token: body.access_token, how: 'refreshed and written back' }
}

async function mollieCall(token, method, p, body) {
  const res = await fetch(`${MOLLIE_API}${p}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Mollie ${method} ${p.split('?')[0]} HTTP ${res.status}: ${json.detail ?? json.title ?? ''}`.trim())
  return json
}

async function mollieChecks() {
  const { PrismaClient } = require('@prisma/client')
  const { PrismaPg } = require('@prisma/adapter-pg')
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DEV_DATABASE_URL }) })
  try {
    let token = null
    if (!(await check('mollie token for the e2e partner', async () => {
      const t = await mollieToken(prisma)
      token = t.token
      return t.how
    }))) return

    let profile = null
    await check('mollie profile readable', async () => {
      const list = await mollieCall(token, 'GET', '/profiles?limit=5')
      profile = list._embedded?.profiles?.[0]
      if (!profile) throw new Error('the organisation has no profile')
      return profile.id
    })
    if (!profile) return

    await check('mollie onboarding status completed', async () => {
      const o = await mollieCall(token, 'GET', '/onboarding/me')
      if (o.status !== 'completed') throw new Error(`onboarding status is "${o.status}"`)
    })

    await check('mollie methods creditcard + bancontact enabled on the profile', async () => {
      const m = await mollieCall(token, 'GET', `/methods?profileId=${profile.id}&testmode=true`)
      const have = new Set((m._embedded?.methods ?? []).map((x) => x.id))
      const missing = ['creditcard', 'bancontact'].filter((x) => !have.has(x))
      if (missing.length) throw new Error(`not enabled: ${missing.join(', ')} (enabled: ${[...have].join(', ')})`)
    })

    await check('mollie test-mode payment with applicationFee created (open)', async () => {
      const p = await mollieCall(token, 'POST', '/payments', {
        profileId: profile.id,
        testmode: true,
        amount: { currency: 'EUR', value: '1.00' },
        description: 'E2E provider contract check (leave: expires)',
        redirectUrl: 'https://local.sunbnb.app:3002/e2e-contract-check',
        applicationFee: { amount: { currency: 'EUR', value: '0.10' }, description: 'E2E contract check fee' },
        metadata: { e2e: 'contract-check' },
      })
      if (p.status !== 'open') throw new Error(`payment ${p.id} has status "${p.status}", expected open`)
      return p.id
    })
  } finally {
    await prisma.$disconnect()
  }
}

// ─── main ────────────────────────────────────────────────────────────────────

if (want('stripe')) {
  let stripe = null
  try {
    stripe = stripeClient()
  } catch (e) {
    fail('stripe client', e)
  }
  if (stripe) {
    await stripeAccountContract(stripe)
    await stripeOldShape(stripe)
    await stripePartnerHealthy(stripe)
  }
}
if (want('mollie')) {
  try {
    await mollieChecks()
  } catch (e) {
    fail('mollie checks', e)
  }
}
if (!onlyArg) console.log('SKIP viva — stub only until the merchant account exists')

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
