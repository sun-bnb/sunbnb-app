import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { PARTNER_APP } from '../../support/env'
import { signInPartner } from '../../support/auth'
import { assertOnboardingSettled } from '../../support/invariants'
import { partnerRow, seedOnboardingPartner, siteProviders } from '../../support/onboarding'

// onboarding / Viva — PARKED 2026-12-08 (founder decision; `PARKED_PROVIDERS` in
// packages/data/src/payment-providers/availability.ts). `/account/viva` redirects to
// `/account/payments`, the hub offers Mollie and Stripe only, `selectPaymentProvider('viva')` and
// `connectViva` refuse, `/api/onboarding-status` carries no Viva field. The parked expectation is
// asserted by the first describe; the three original connect / verify / disconnect tests below are
// `test.skip` ("Viva parked 2026-12-08") and stay for the day Viva is un-parked.
// Original header: (in-repo accounts stub, packages/data/src/viva/accounts.ts) — `/account/viva`.
// `connectViva` creates the merchant ONCE, the stub verifies it on its first status retrieve
// (VIVA_STUB_AUTO_VERIFY is unset in the e2e overlay), `disconnectViva` clears the five columns.
// The venue only moves to Viva when Viva is READY: the partner starts with Mollie connected and
// selects Viva, so "guests keep paying through Mollie" is visible until verification.

const INVITATION = 'https://stub.viva.local/**'

/** The stub's invitation link is a made-up host: serve a stand-in so the browser can land there. */
async function stubInvitationPage(page: Page): Promise<void> {
  await page.route(INVITATION, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Viva onboarding (stub)</h1>' }),
  )
}

async function seed(page: Page) {
  const partner = await seedOnboardingPartner({
    country: 'ES',
    connected: ['mollie-connected'],
    selected: 'viva',
    site: 'mollie',
  })
  await signInPartner(page.context(), partner.email, partner.password)
  return partner
}

test.describe('Viva (stub) — parked 2026-12-08', () => {
  // Viva parked 2026-12-08
  test.skip('connect -> pending -> verified switches the venue', async ({ page }) => {
    const partner = await seed(page)
    await stubInvitationPage(page)

    await page.goto(`${PARTNER_APP}/account/viva`)
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Connect Viva' }).click()

    // The browser is sent to Viva's invitation link.
    await page.waitForURL(/stub\.viva\.local\/onboarding\/stub_acct_/)
    const row = await partnerRow(partner.userId)
    expect(row.vivaAccountId).toMatch(/^stub_acct_/)
    expect(row.vivaVerificationStatus).toBe('pending')
    expect(row.vivaMerchantId).toBeNull()
    expect(row.vivaConnectedAt).not.toBeNull()
    // Pending: Viva is not ready, so guests stay on Mollie.
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])

    // Back from Viva's onboarding (the returnUrl the app registered).
    await page.goto(`${PARTNER_APP}/account/viva?connected=1`)
    await expect(page.getByText(/Your Viva account has been connected/)).toBeVisible()
    await expect(page.getByText('Pending', { exact: true })).toBeVisible()
    await expect(page.getByText(/We sent a Viva onboarding invitation to/)).toBeVisible()
    await assertOnboardingSettled(partner.userId)

    await page.getByRole('button', { name: 'Refresh status' }).click()
    await expect(page.getByText('Verified', { exact: true })).toBeVisible()
    await expect(page.getByText(/^stub_merchant_stub_acct_/)).toBeVisible()

    const verified = await partnerRow(partner.userId)
    expect(verified.vivaVerificationStatus).toBe('verified')
    expect(verified.vivaMerchantId).toMatch(/^stub_merchant_/)
    expect(verified.vivaAccountId).toBe(row.vivaAccountId)
    expect(await siteProviders(partner.userId)).toEqual(['viva'])

    // The provider hub agrees: guests pay with Viva.
    await page.goto(`${PARTNER_APP}/account/payments`)
    await expect(
      page.locator('.card', { has: page.getByRole('heading', { name: 'Viva', exact: true }) }).getByText('Guests pay with this'),
    ).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  // Viva parked 2026-12-08
  test.skip('a second connect never creates a second merchant', async ({ page }) => {
    const partner = await seed(page)
    await stubInvitationPage(page)

    // Two tabs on the same not-connected page: the second Connect click comes after the first one won.
    await page.goto(`${PARTNER_APP}/account/viva`)
    const stale = await page.context().newPage()
    await stubInvitationPage(stale)
    await stale.goto(`${PARTNER_APP}/account/viva`)
    await expect(stale.getByRole('button', { name: 'Connect Viva' })).toBeVisible()

    await page.getByRole('button', { name: 'Connect Viva' }).click()
    await page.waitForURL(/stub\.viva\.local/)
    const first = (await partnerRow(partner.userId)).vivaAccountId
    expect(first).toMatch(/^stub_acct_/)

    await stale.getByRole('button', { name: 'Connect Viva' }).click()
    // No fresh invitation (there is none to reissue): the page stays and the account id is unchanged.
    await expect(stale.getByRole('button', { name: 'Connect Viva' })).toBeEnabled()
    await stale.waitForTimeout(500)
    expect(stale.url()).not.toMatch(/stub\.viva\.local/)
    expect((await partnerRow(partner.userId)).vivaAccountId).toBe(first)

    // Reload: one connected account, still the same one.
    await stale.reload()
    await expect(stale.getByRole('button', { name: 'Connect Viva' })).toHaveCount(0)
    expect((await partnerRow(partner.userId)).vivaAccountId).toBe(first)
    await assertOnboardingSettled(partner.userId)
  })

  // Viva parked 2026-12-08
  test.skip('disconnect clears the connection', async ({ page }) => {
    const partner = await seed(page)
    await stubInvitationPage(page)
    page.on('dialog', (d) => void d.accept())

    await page.goto(`${PARTNER_APP}/account/viva`)
    await page.getByRole('button', { name: 'Connect Viva' }).click()
    await page.waitForURL(/stub\.viva\.local/)
    await page.goto(`${PARTNER_APP}/account/viva`)
    await page.getByRole('button', { name: 'Refresh status' }).click()
    await expect(page.getByText('Verified', { exact: true })).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['viva'])

    await page.getByRole('button', { name: 'Disconnect' }).click()
    await expect(page.getByRole('button', { name: 'Connect Viva' })).toBeVisible()

    const row = await partnerRow(partner.userId)
    expect(row.vivaAccountId).toBeNull()
    expect(row.vivaMerchantId).toBeNull()
    expect(row.vivaVerificationStatus).toBeNull()
    expect(row.vivaConnectedAt).toBeNull()
    await assertOnboardingSettled(partner.userId)
  })
})

test.describe('Viva is parked (2026-12-08)', () => {
  test('/account/viva redirects to the payments hub, which offers Mollie and Stripe only', async ({ page }) => {
    const partner = await seedOnboardingPartner({ country: 'ES', connected: ['mollie-connected'], selected: 'mollie', site: 'mollie' })
    await signInPartner(page.context(), partner.email, partner.password)

    for (const url of [`${PARTNER_APP}/account/viva`, `${PARTNER_APP}/account/viva?connected=1`]) {
      await page.goto(url)
      await expect(page).toHaveURL(`${PARTNER_APP}/account/payments`)
      await expect(page.getByRole('heading', { name: 'Payments', exact: true })).toBeVisible()
      expect(await page.getByRole('heading', { level: 2 }).allTextContents()).toEqual(['Mollie', 'Stripe'])
      await expect(page.locator('body')).not.toContainText(/viva/i)
    }
    // Nothing was written by landing there.
    const row = await partnerRow(partner.userId)
    expect(row.vivaAccountId).toBeNull()
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])
    await assertOnboardingSettled(partner.userId)
  })

  test('the account page has no Viva card terminal row, and the onboarding status carries nothing about Viva', async ({ page }) => {
    // A partner that connected Viva before it was parked: still nothing about Viva is surfaced.
    const partner = await seedOnboardingPartner({
      country: 'ES',
      connected: ['mollie-connected', 'viva-verified'],
      selected: 'viva',
      site: 'viva',
    })
    await signInPartner(page.context(), partner.email, partner.password)

    await page.goto(`${PARTNER_APP}/account`)
    await expect(page.locator('h1, h2').first()).toBeVisible()
    await expect(page.getByText('Card terminal (Viva)')).toHaveCount(0)
    await expect(page.getByRole('link', { name: /viva/i })).toHaveCount(0)

    const res = await page.request.get(`${PARTNER_APP}/api/onboarding-status`)
    expect(res.status()).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(JSON.stringify(body), 'no Viva field or value').not.toMatch(/viva/i)
    // A stored parked selection reads as the first offered provider (Mollie).
    expect(body.selected).toBe('mollie')
    expect(body.provider).not.toBe('viva')
    // (No assertOnboardingSettled here: the seeded state is a legacy stored Viva selection on purpose.)
  })
})
