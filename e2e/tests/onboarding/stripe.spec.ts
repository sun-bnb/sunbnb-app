import type { Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { PARTNER_APP } from '../../support/env'
import { signInPartner } from '../../support/auth'
import { assertOnboardingSettled } from '../../support/invariants'
import {
  partnerRow,
  persistentStripePartnerLogin,
  seedOnboardingPartner,
  type OnboardingPartner,
} from '../../support/onboarding'
import { stripeClient } from '../../support/providers/stripe-api'
import { deleteStripeAccountsOf, stripeAccountsOf } from '../../support/providers/stripe-accounts'
import { providerPartnerState } from '../../support/seed'

// onboarding / Stripe — `/account/stripe` on the REAL Stripe TEST platform. A new account is
// Stripe-managed: Start -> Stripe's embedded `account_onboarding` component (an iframe, NOT operated
// here: it is Stripe's screen) -> Verification -> Complete. Every account a test creates is deleted
// in afterEach; the persistent Stripe partner's account is never touched.

const stripeFrame = (page: Page) => page.locator('iframe[src*="stripe.com"], iframe[name^="stripe-"]').first()

let partner: OnboardingPartner | null = null
const created: string[] = []

test.afterEach(async () => {
  if (!partner) return
  const failed = await deleteStripeAccountsOf(partner.userId, created)
  created.length = 0
  partner = null
  expect(failed, 'Stripe test accounts that could not be deleted').toEqual([])
})

test.describe('Stripe (Stripe-managed onboarding)', () => {
  test('start creates ONE Stripe-managed account, mounts Stripe onboarding, resumes after a reload, disconnects', async ({ page }) => {
    partner = await seedOnboardingPartner({ country: 'ES', selected: 'stripe', site: 'stripe' })
    await signInPartner(page.context(), partner.email, partner.password)
    page.on('dialog', (d) => void d.accept())

    await page.goto(`${PARTNER_APP}/account/stripe`)
    await expect(page.getByRole('heading', { name: 'Stripe payments' })).toBeVisible()
    const steps = page.getByRole('list', { name: 'Stripe onboarding progress' })
    await expect(steps.locator('[aria-current="step"]')).toHaveText(/Start/)

    await page.getByRole('button', { name: /^Company/ }).click()

    // Step 2: Stripe's onboarding component is mounted for the new account.
    await expect(page.getByRole('heading', { name: 'Complete your details with Stripe' })).toBeVisible()
    await expect(steps.locator('[aria-current="step"]')).toHaveText(/Stripe onboarding/)
    await expect(stripeFrame(page)).toBeAttached({ timeout: 30_000 })

    const row = await partnerRow(partner.userId)
    expect(row.stripeConnectAccountId).toMatch(/^acct_/)
    expect(row.stripeConnectConnectedAt).not.toBeNull()
    const accountId = row.stripeConnectAccountId!
    created.push(accountId)

    // Stripe says the same: the account carries our partner id and is Stripe-managed (v2, dashboard none).
    const remote = await stripeClient().accounts.retrieve(accountId)
    expect(remote.metadata?.partnerAccountId).toBe(partner.userId)
    expect(remote.country).toBe('ES')
    expect(await stripeAccountsOf(partner.userId)).toEqual([accountId])

    // Reload resumes the same account: no second one.
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Complete your details with Stripe' })).toBeVisible()
    await expect(stripeFrame(page)).toBeAttached({ timeout: 30_000 })
    expect((await partnerRow(partner.userId)).stripeConnectAccountId).toBe(accountId)
    expect(await stripeAccountsOf(partner.userId)).toEqual([accountId])
    await assertOnboardingSettled(partner.userId)

    // Disconnect: our columns clear (the Stripe account itself is kept by design), back to Start.
    await page.getByRole('button', { name: 'Disconnect' }).click()
    await expect(steps.locator('[aria-current="step"]')).toHaveText(/Start/)
    const after = await partnerRow(partner.userId)
    expect(after.stripeConnectAccountId).toBeNull()
    expect(after.stripeConnectConnectedAt).toBeNull()
    expect(after.stripeConnectOnboardingStatus).toBeNull()
    expect(after.stripeConnectRequirementsDue).toEqual([])
    await assertOnboardingSettled(partner.userId)
  })

  test('without a country Start is refused and no Stripe account is created', async ({ page }) => {
    partner = await seedOnboardingPartner({ country: null, selected: 'stripe' })
    await signInPartner(page.context(), partner.email, partner.password)
    await page.goto(`${PARTNER_APP}/account/stripe`)
    await expect(page.getByText('Set your business country first.')).toBeVisible()
    await expect(page.getByRole('button', { name: /^Company/ })).toBeDisabled()
    expect((await partnerRow(partner.userId)).stripeConnectAccountId).toBeNull()
    expect(await stripeAccountsOf(partner.userId)).toEqual([])
    await assertOnboardingSettled(partner.userId)
  })

  // READ-ONLY. The persistent Stripe e2e partner owns the only onboarded account (its id column is
  // unique), so the Complete state is checked by signing in AS that partner. Nothing is clicked.
  test('a complete account shows Complete, the notification banner and account management', async ({ page }) => {
    const state = await providerPartnerState('stripe')
    test.skip(!state.ready, state.reason)
    const login = persistentStripePartnerLogin()
    test.skip(!login, 'E2E_PARTNER_PASSWORD is not set in e2e/.env.e2e.local')
    await signInPartner(page.context(), login!.email, login!.password)

    await page.goto(`${PARTNER_APP}/account/stripe`)
    const steps = page.getByRole('list', { name: 'Stripe onboarding progress' })
    await expect(steps.locator('[aria-current="step"]')).toHaveText(/Complete/)
    await expect(page.getByText('Your Stripe account is ready to take payments.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Stripe account' })).toBeVisible()
    // The two embedded components Stripe requires when there is no Stripe dashboard.
    await expect(page.locator('stripe-connect-notification-banner')).toBeAttached({ timeout: 30_000 })
    await expect(page.locator('stripe-connect-account-management')).toBeAttached({ timeout: 30_000 })
    await expect(stripeFrame(page)).toBeAttached({ timeout: 30_000 })
    await expect(page.getByRole('tab', { name: 'Payouts' })).toBeVisible()
    // Not the onboarding step, and no way back to Start.
    await expect(page.getByRole('heading', { name: 'Complete your details with Stripe' })).toHaveCount(0)

  })
})
