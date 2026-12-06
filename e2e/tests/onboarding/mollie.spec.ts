import { test, expect } from '../../fixtures'
import { PARTNER_APP } from '../../support/env'
import { signInPartner } from '../../support/auth'
import { fakeMollie } from '../../support/fake-mollie'
import { assertOnboardingSettled } from '../../support/invariants'
import { partnerEnvValue, partnerRow, seedOnboardingPartner } from '../../support/onboarding'

// onboarding / Mollie — the partner app's REAL authorize -> callback flow (apps/partner/app/api/mollie)
// against the FAKE Mollie of support/fake-mollie.ts (env seam api/_lib/mollie-endpoints.ts, only in the
// onboarding run). Mollie's own consent screen is not automated: the fake redirects straight back.

const SCOPES = [
  'payments.read',
  'payments.write',
  'refunds.read',
  'refunds.write',
  'profiles.read',
  'profiles.write',
  'onboarding.read',
  'onboarding.write',
]

test.beforeEach(async () => {
  await fakeMollie.reset()
})

async function freshPartner(page: import('@playwright/test').Page, connected = false) {
  const partner = await seedOnboardingPartner({
    country: 'ES',
    selected: 'mollie',
    site: 'mollie',
    ...(connected ? { connected: ['mollie-connected' as const] } : {}),
  })
  await signInPartner(page.context(), partner.email, partner.password)
  // The sign-in itself reads the granted scopes of a connected partner from the fake; start clean.
  await fakeMollie.reset()
  return partner
}

const connectButton = (page: import('@playwright/test').Page) => page.getByRole('link', { name: 'Connect Mollie account' })

test.describe('Mollie connect (fake authorization server)', () => {
  test('connect: authorize carries client_id, scopes, state and redirect_uri; the callback stores tokens + profile and enables methods', async ({ page }) => {
    const partner = await freshPartner(page)
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()

    await connectButton(page).click()
    await page.waitForURL(/\/account\/mollie\?success=true/)
    await expect(page.getByText('Your Mollie account has been connected successfully!')).toBeVisible()
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()
    await expect(page.getByText(fakeMollie.profileId, { exact: true })).toBeVisible()

    const requests = await fakeMollie.requests()

    // 1. The authorize redirect.
    const authorize = requests.find((r) => r.path === '/oauth2/authorize')!
    expect(authorize, 'the browser was sent to the authorize endpoint').toBeTruthy()
    const expectedClientId = partnerEnvValue('MOLLIE_CLIENT_ID')
    expect(expectedClientId).not.toBe('')
    expect(authorize.query.client_id === expectedClientId, 'client_id is the app MOLLIE_CLIENT_ID').toBe(true)
    expect(authorize.query.redirect_uri).toBe(`${PARTNER_APP}/api/mollie/callback`)
    expect(authorize.query.response_type).toBe('code')
    expect(authorize.query.approval_prompt).toBe('force')
    expect(authorize.query.state).toMatch(/^[0-9a-f]{32}$/)
    // The scopes are joined with '+' by the app and URL-encoded again (%2B), so the receiver may
    // see either separator: split on both.
    expect(authorize.query.scope.split(/[+\s]/).sort()).toEqual([...SCOPES].sort())

    // 2. The code exchange.
    const token = requests.find((r) => r.path === '/oauth2/tokens')!
    expect(token.method).toBe('POST')
    expect(token.body).toMatchObject({
      grant_type: 'authorization_code',
      redirect_uri: `${PARTNER_APP}/api/mollie/callback`,
      client_secret: '***',
    })
    expect(String(token.body!.code)).toMatch(/^fake_code_/)
    expect((token.body!.client_id as string) === expectedClientId).toBe(true)

    // 3. Profile + onboarding read with the NEW access token, then the default methods enabled.
    const row = await partnerRow(partner.userId)
    expect(row.mollieAccessToken).toMatch(/^access_e2efake_/)
    expect(row.mollieRefreshToken).toMatch(/^refresh_e2efake_/)
    expect(row.mollieProfileId).toBe(fakeMollie.profileId)
    expect(row.mollieOnboardingStatus).toBe('completed')
    const msLeft = row.mollieTokenExpiresAt!.getTime() - Date.now()
    expect(msLeft).toBeGreaterThan(50 * 60_000)
    expect(msLeft).toBeLessThanOrEqual(61 * 60_000)

    const api = requests.filter((r) => r.path.startsWith('/v2/'))
    expect(api.length).toBeGreaterThan(0)
    for (const r of api) expect(r.bearer, `${r.method} ${r.path} carries the new token`).toBe(row.mollieAccessToken)
    expect(api.some((r) => r.method === 'GET' && r.path === '/v2/onboarding/me')).toBe(true)
    expect(api.some((r) => r.method === 'GET' && r.path === '/v2/profiles')).toBe(true)
    const enabled = api
      .filter((r) => r.method === 'POST' && /\/v2\/profiles\/[^/]+\/methods\//.test(r.path))
      .map((r) => r.path.split('/').pop())
    expect(enabled.sort()).toEqual(['applepay', 'banktransfer', 'bancontact', 'creditcard', 'ideal'].sort())

    // 4. The readiness panel (live /api/mollie/readiness-check against the fake) goes green.
    await expect(page.getByText('Payment readiness')).toBeVisible()
    await expect(page.getByText('5 payment methods enabled')).toBeVisible()
    await expect(page.getByText('Ready', { exact: true })).toBeVisible()

    await assertOnboardingSettled(partner.userId)
  })

  test('connect with onboarding "needs-data": the bootstrap submits the partner data and completes it', async ({ page }) => {
    await fakeMollie.set({ onboarding: 'needs-data' })
    const partner = await freshPartner(page)
    await fakeMollie.set({ onboarding: 'needs-data' })
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await connectButton(page).click()
    await page.waitForURL(/success=true/)

    const submit = (await fakeMollie.requests()).find((r) => r.method === 'POST' && r.path === '/v2/onboarding/me')!
    expect(submit, 'the bootstrap submitted onboarding data').toBeTruthy()
    expect(submit.body).toMatchObject({
      organization: { name: 'E2E Onboarding Beach SL', address: { city: 'Málaga', postalCode: '29001', country: 'ES' } },
      profile: { email: partner.email },
    })
    expect((await partnerRow(partner.userId)).mollieOnboardingStatus).toBe('completed')
    await assertOnboardingSettled(partner.userId)
  })

  test('connect still succeeds when enabling payment methods fails (bootstrap is non-fatal)', async ({ page }) => {
    const partner = await freshPartner(page)
    await fakeMollie.set({ enableMethods: 'fail' })
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await connectButton(page).click()
    await page.waitForURL(/success=true/)
    await expect(page.getByText('Your Mollie account has been connected successfully!')).toBeVisible()
    const row = await partnerRow(partner.userId)
    expect(row.mollieAccessToken).toMatch(/^access_e2efake_/)
    expect(row.mollieProfileId).toBe(fakeMollie.profileId)
    // No method is enabled: the readiness panel says so.
    await expect(page.getByText('No payment methods enabled')).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  test('denied consent: error banner, no token exchange, nothing stored', async ({ page }) => {
    const partner = await freshPartner(page)
    await fakeMollie.set({ authorize: 'denied' })
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await connectButton(page).click()
    await page.waitForURL(/error=access_denied/)
    await expect(page.getByText('You denied access to your Mollie account.')).toBeVisible()
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    expect((await fakeMollie.requests()).some((r) => r.path === '/oauth2/tokens')).toBe(false)
    expect((await partnerRow(partner.userId)).mollieAccessToken).toBeNull()
    await assertOnboardingSettled(partner.userId)
  })

  test('a callback with a different state is refused before any token exchange', async ({ page }) => {
    const partner = await freshPartner(page)
    await fakeMollie.set({ authorize: 'bad-state' })
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await connectButton(page).click()
    await page.waitForURL(/error=invalid_state/)
    await expect(page.getByText('Authorization failed — invalid state. Please try again.')).toBeVisible()
    expect((await fakeMollie.requests()).some((r) => r.path === '/oauth2/tokens')).toBe(false)
    expect((await partnerRow(partner.userId)).mollieAccessToken).toBeNull()
    await assertOnboardingSettled(partner.userId)
  })

  test('a callback without the state cookie, or without a code, is refused', async ({ page }) => {
    const partner = await freshPartner(page)
    await page.goto(`${PARTNER_APP}/api/mollie/callback?code=x&state=y`)
    await expect(page).toHaveURL(/error=invalid_state/)
    await page.goto(`${PARTNER_APP}/api/mollie/callback?state=y`)
    await expect(page).toHaveURL(/error=missing_params/)
    await expect(page.getByText('Authorization failed — missing parameters from Mollie.')).toBeVisible()
    expect((await fakeMollie.requests()).some((r) => r.path === '/oauth2/tokens')).toBe(false)
    await assertOnboardingSettled(partner.userId)
  })

  test('token-exchange failure: error banner and no half-written connection', async ({ page }) => {
    const partner = await freshPartner(page)
    await fakeMollie.set({ token: 'fail' })
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await connectButton(page).click()
    await page.waitForURL(/error=token_exchange_failed/)
    await expect(page.getByText('Could not complete connection with Mollie. Please try again.')).toBeVisible()
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    const requests = await fakeMollie.requests()
    expect(requests.filter((r) => r.path === '/oauth2/tokens')).toHaveLength(1)
    expect(requests.some((r) => r.path.startsWith('/v2/'))).toBe(false)
    const row = await partnerRow(partner.userId)
    expect(row.mollieAccessToken).toBeNull()
    expect(row.mollieRefreshToken).toBeNull()
    expect(row.mollieProfileId).toBeNull()
    await assertOnboardingSettled(partner.userId)
  })

  test('returnTo: a same-origin path is honoured, an external one is ignored', async ({ page }) => {
    const partner = await freshPartner(page)
    await page.goto(`${PARTNER_APP}/api/mollie/authorize?returnTo=${encodeURIComponent('/account/payments')}`)
    await page.waitForURL(/\/account\/payments$/)
    expect((await partnerRow(partner.userId)).mollieAccessToken).toMatch(/^access_e2efake_/)

    await fakeMollie.reset()
    await page.goto(`${PARTNER_APP}/api/mollie/authorize?returnTo=${encodeURIComponent('//evil.example/x')}`)
    await page.waitForURL(/\/account\/mollie\?success=true/)
    await assertOnboardingSettled(partner.userId)
  })

  test('authorize without a session is refused', async ({ request }) => {
    const res = await request.get(`${PARTNER_APP}/api/mollie/authorize`, { maxRedirects: 0 })
    expect(res.status()).toBe(401)
    expect((await fakeMollie.requests()).some((r) => r.path === '/oauth2/authorize')).toBe(false)
  })

  test('refresh status re-reads profile + onboarding; disconnect clears the connection', async ({ page }) => {
    const partner = await freshPartner(page, true)
    page.on('dialog', (d) => void d.accept())
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await expect(page.getByText('Connected', { exact: true })).toBeVisible()

    await fakeMollie.reset()
    await page.getByRole('button', { name: 'Refresh status' }).click()
    await expect
      .poll(async () => (await fakeMollie.requests()).some((r) => r.path === '/v2/profiles'))
      .toBe(true)
    // The seeded token is not expired: no token refresh is attempted.
    expect((await fakeMollie.requests()).some((r) => r.path === '/oauth2/tokens')).toBe(false)
    await expect.poll(async () => (await partnerRow(partner.userId)).mollieProfileId).toBe(fakeMollie.profileId)

    await page.getByRole('button', { name: 'Disconnect' }).click()
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    const row = await partnerRow(partner.userId)
    expect(row.mollieAccessToken).toBeNull()
    expect(row.mollieRefreshToken).toBeNull()
    expect(row.mollieProfileId).toBeNull()
    expect(row.mollieOnboardingStatus).toBeNull()
  })

  // PRODUCT DEFECT (found by assertOnboardingSettled): `disconnectMollie` nulls the tokens, profile
  // and onboarding status but NOT `mollieTokenExpiresAt`, leaving a stale expiry on a disconnected
  // account. Expected: every Mollie column cleared.
  // REGRESSION (fixed 2026-12-06; was:) apps/partner/app/account/mollie/actions.ts:17-25 (the `data` list had no
  // `mollieTokenExpiresAt: null`) -> "mollie: expiresAt left behind without an access token".
  test('disconnect leaves no half-written Mollie column (stale mollieTokenExpiresAt)', async ({ page }) => {
    const partner = await freshPartner(page, true)
    page.on('dialog', (d) => void d.accept())
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await page.getByRole('button', { name: 'Disconnect' }).click()
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    expect((await partnerRow(partner.userId)).mollieTokenExpiresAt).toBeNull()
    await assertOnboardingSettled(partner.userId)
  })
})
