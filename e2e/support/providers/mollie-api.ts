import { readFileSync } from 'fs'
import path from 'path'
import { chromium } from '@playwright/test'
import { PARTNER_APP, REPO_ROOT, isRemote } from '../env'
import { prisma } from '../prisma'
import { signInPartner } from '../auth'
import { persistentPartnerLogin } from '../onboarding'
import { DEV_DATABASE_URL } from '../prisma'
import { PARTNERS } from '../seed'

// Reading the REAL Mollie test mode (track 036 P1b): what does Mollie say about payment `tr_…`?
// Used for "the provider charges venue + fee", "the money really went back" and for finding the
// payment the guest's browser was sent to.
//
// The payments live on the e2e partner's own Mollie organisation (Mollie for Platforms), so they
// are read with THAT partner's OAuth access token. The token comes from the product's own token
// manager (`getValidMollieToken`, packages/data/src/mollie-tokens.ts): a pure read of the dev
// database while the stored token is fresh, a refresh under the per-partner advisory lock when it
// is due — the same code path the apps use, so the runner can never rotate the refresh token
// behind the apps' back. The token is never logged; errors carry the HTTP status only.

const MOLLIE_API = 'https://api.mollie.com/v2'

/** `KEY=value` / `export KEY=value` lines of an app's `.env.local` (values never leave this module). */
function appEnv(app: 'user' | 'partner', keys: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  let text = ''
  try {
    text = readFileSync(path.join(REPO_ROOT, 'apps', app, '.env.local'), 'utf8')
  } catch {
    return out
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '')
    const eq = line.indexOf('=')
    if (eq < 1 || line.startsWith('#')) continue
    const key = line.slice(0, eq).trim()
    if (keys.includes(key)) out[key] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
  }
  return out
}

let tokenManager: Promise<(partnerAccountId: string) => Promise<string>> | null = null

/** The product's `getValidMollieToken`, bound to the dev database and the app's OAuth client. */
function productTokenManager() {
  tokenManager ??= (async () => {
    // `@repo/data`'s client binds to POSTGRES_URL at import; a refresh needs the OAuth client.
    // On the test target the client MUST bind to the target database even if a shell exported another.
    if (isRemote()) process.env.POSTGRES_URL = DEV_DATABASE_URL
    else process.env.POSTGRES_URL ||= DEV_DATABASE_URL
    for (const [key, value] of Object.entries(appEnv('user', ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET']))) {
      process.env[key] ||= value
    }
    const mod = (await import('../../../packages/data/src/mollie-tokens')) as {
      getValidMollieToken: (partnerAccountId: string) => Promise<string>
    }
    return mod.getValidMollieToken
  })()
  return tokenManager
}

// ── Remote target: the runner never refreshes ───────────────────────────────
// On the test environment the e2e partner's tokens belong to THAT environment's own Mollie OAuth
// app (one app per environment), so a refresh from this machine can never work and its client secret
// is deliberately not here. The runner only READS the token from the target database; when it is
// expired / about to be, the DEPLOYED partner app refreshes it through its own code: signing in as
// the Mollie e2e partner and pressing "Refresh status" on /account/mollie runs `refreshMollieTokens`
// -> `getValidMollieToken` (apps/partner/app/account/mollie/actions.ts) under the product's
// per-partner lock. Margin: refresh when under 5 minutes are left (the product's own is 2).
const REMOTE_TOKEN_MARGIN_MS = 5 * 60_000
let remoteRefresh: Promise<void> | null = null

async function remoteTokenRow() {
  return prisma.partnerAccount.findUnique({
    where: { userId: PARTNERS.mollie.userId },
    select: { mollieAccessToken: true, mollieTokenExpiresAt: true },
  })
}

const remoteTokenFresh = (row: { mollieAccessToken: string | null; mollieTokenExpiresAt: Date | null } | null): boolean =>
  !!row?.mollieAccessToken && (!row.mollieTokenExpiresAt || row.mollieTokenExpiresAt.getTime() - Date.now() > REMOTE_TOKEN_MARGIN_MS)

async function refreshThroughDeployedApp(): Promise<void> {
  const login = persistentPartnerLogin('mollie')
  if (!login) throw new Error('the Mollie e2e partner token is due and E2E_PARTNER_PASSWORD is not set in e2e/.env.e2e.local, so the deployed app cannot be asked to refresh it')
  const before = (await remoteTokenRow())?.mollieTokenExpiresAt?.getTime() ?? 0
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext()
    await signInPartner(context, login.email, login.password)
    const page = await context.newPage()
    await page.goto(`${PARTNER_APP}/account/mollie`)
    const refresh = page.getByRole('button', { name: 'Refresh status' })
    await refresh.waitFor({ state: 'visible', timeout: 60_000 })
    await refresh.click()
    // The action returns when the product has refreshed (or failed): wait for the stored expiry to move.
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const row = await remoteTokenRow()
      if (remoteTokenFresh(row) && (row!.mollieTokenExpiresAt?.getTime() ?? 0) !== before) return
      await new Promise((r) => setTimeout(r, 1_000))
    }
  } finally {
    await browser.close()
  }
}

async function remoteMollieToken(): Promise<string> {
  let row = await remoteTokenRow()
  if (!remoteTokenFresh(row)) {
    remoteRefresh ??= refreshThroughDeployedApp().finally(() => {
      remoteRefresh = null
    })
    await remoteRefresh
    row = await remoteTokenRow()
  }
  if (!remoteTokenFresh(row)) {
    throw new Error('Mollie access token of the e2e partner is expired and the deployed app could not refresh it (the refresh token looks dead: reconnect the partner)')
  }
  return row!.mollieAccessToken!
}

async function mollieFetch(pathAndQuery: string): Promise<Record<string, any>> {
  const token = isRemote() ? await remoteMollieToken() : await (await productTokenManager())(PARTNERS.mollie.userId)
  const sep = pathAndQuery.includes('?') ? '&' : '?'
  const res = await fetch(`${MOLLIE_API}${pathAndQuery}${sep}testmode=true`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    // Never the body of an auth error, never the token.
    throw new Error(`Mollie API GET ${pathAndQuery.split('?')[0]} answered HTTP ${res.status}`)
  }
  return (await res.json()) as Record<string, any>
}

export type MollieStatus = 'open' | 'pending' | 'authorized' | 'paid' | 'failed' | 'canceled' | 'expired'

export interface MolliePayment {
  id: string
  status: MollieStatus
  /** What Mollie charges the guest, in EUR. */
  amount: number
  /** The platform's `applicationFee` on the payment, in EUR (0 when none). */
  applicationFee: number
  /** `amountRefunded` — what Mollie has PROCESSED back to the guest, in EUR. */
  amountRefunded: number
  /** Sum of the payment's refunds that are not failed / canceled (queued and pending included), in EUR. */
  refundsTotal: number
  /** The whole amount is on its way back or back: `refundsTotal >= amount` (refunds are always full). */
  refunded: boolean
  method: string | null
  description: string
  /** The hosted checkout URL (absent once the payment is resolved). */
  checkoutUrl: string | null
  /** The product's metadata (`{ type, entityId, … }`), parsed. */
  metadata: Record<string, unknown> | null
  isCancelable: boolean
}

const eur = (v: unknown): number => {
  const n = Number((v as { value?: string } | undefined)?.value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function parseMeta(raw: unknown): Record<string, unknown> | null {
  try {
    if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>
    if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  } catch {
    /* not JSON */
  }
  return null
}

function shape(p: Record<string, any>, refundsTotal: number): MolliePayment {
  const amount = eur(p.amount)
  return {
    id: String(p.id),
    status: p.status as MollieStatus,
    amount,
    applicationFee: eur(p.applicationFee?.amount),
    amountRefunded: eur(p.amountRefunded),
    refundsTotal,
    refunded: amount > 0 && Math.round(Math.max(refundsTotal, eur(p.amountRefunded)) * 100) >= Math.round(amount * 100),
    method: (p.method as string | null) ?? null,
    description: String(p.description ?? ''),
    checkoutUrl: (p._links?.checkout?.href as string | undefined) ?? null,
    metadata: parseMeta(p.metadata),
    isCancelable: p.isCancelable === true,
  }
}

/** One payment of the e2e partner's Mollie organisation, with its refunds. */
export async function molliePayment(ref: string): Promise<MolliePayment> {
  if (!/^tr_[A-Za-z0-9]{1,50}$/.test(ref)) throw new Error(`not a Mollie paymentRef (tr_…): ${ref}`)
  const p = await mollieFetch(`/payments/${ref}?embed=refunds`)
  const refunds = ((p._embedded?.refunds ?? []) as Array<Record<string, any>>).filter(
    (r) => r.status !== 'failed' && r.status !== 'canceled',
  )
  const refundsTotal = refunds.reduce((sum, r) => sum + eur(r.amount), 0)
  return shape(p, Math.round(refundsTotal * 100) / 100)
}

/** The newest payments of the e2e partner's organisation (newest first; refunds not embedded). */
export async function recentMolliePayments(limit = 25): Promise<MolliePayment[]> {
  const body = await mollieFetch(`/payments?limit=${limit}`)
  return ((body._embedded?.payments ?? []) as Array<Record<string, any>>).map((p) => shape(p, eur(p.amountRefunded)))
}

/** Poll Mollie until the payment reaches one of `statuses` (the hosted page resolves asynchronously). */
export async function waitForMollieStatus(
  ref: string,
  statuses: MollieStatus[],
  timeoutMs = 30_000,
): Promise<MolliePayment> {
  const deadline = Date.now() + timeoutMs
  let last: MolliePayment
  for (;;) {
    last = await molliePayment(ref)
    if (statuses.includes(last.status)) return last
    if (Date.now() > deadline) {
      throw new Error(`Mollie payment ${ref} is "${last.status}" after ${timeoutMs} ms; expected ${statuses.join(' | ')}`)
    }
    await new Promise((r) => setTimeout(r, 750))
  }
}

/** Is the stored OAuth token usable right now? (One cheap authenticated read; used by global setup.) */
export async function mollieApiReachable(): Promise<{ ok: boolean; reason: string }> {
  try {
    await mollieFetch('/payments?limit=1')
    return { ok: true, reason: '' }
  } catch (err) {
    return { ok: false, reason: (err as Error).message }
  }
}
