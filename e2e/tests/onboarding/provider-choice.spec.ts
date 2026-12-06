import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { PARTNER_APP } from '../../support/env'
import { signInPartner } from '../../support/auth'
import { assertOnboardingSettled } from '../../support/invariants'
import { partnerRow, seedOnboardingPartner, siteProviders, type SeedOnboardingPartnerInput } from '../../support/onboarding'

// onboarding / provider choice — `/account/payments` (apps/partner/app/account/payments): the
// options follow `PartnerAccount.country` (`availability.ts`); the SELECTED provider is stored at
// once, the EFFECTIVE one (`Site.paymentProvider`) only flips when the selection is ready.

const card = (page: Page, name: string): Locator =>
  page.locator('.card', { has: page.getByRole('heading', { name, exact: true }) })

async function open(page: Page, input: SeedOnboardingPartnerInput) {
  const partner = await seedOnboardingPartner(input)
  await signInPartner(page.context(), partner.email, partner.password)
  await page.goto(`${PARTNER_APP}/account/payments`)
  await expect(page.getByRole('heading', { name: 'Payments', exact: true })).toBeVisible()
  return partner
}

test.describe('provider choice', () => {
  test('Spain offers all three; Mollie has no card-at-the-lounger there', async ({ page }) => {
    const partner = await open(page, { country: 'ES', site: 'mollie' })
    for (const name of ['Mollie', 'Viva', 'Stripe']) {
      await expect(card(page, name).locator('dd').first()).toHaveText('✓')
    }
    await expect(card(page, 'Mollie').getByText('Mollie Tap to Pay is not available in Spain')).toBeVisible()
    await expect(card(page, 'Mollie').getByText('None', { exact: true })).toBeVisible()
    await expect(card(page, 'Viva').getByText('Viva.com Terminal app', { exact: true })).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Tap to Pay on the staff phone', { exact: true })).toBeVisible()
    // Legacy default selection = Mollie, not connected: the setup banner, not the switch banner.
    await expect(card(page, 'Mollie').getByText('Selected', { exact: true })).toBeVisible()
    await expect(page.getByText('Finish setting up Mollie so guests can pay online.')).toBeVisible()
    await expect(card(page, 'Viva').getByRole('button', { name: 'Select' })).toBeEnabled()
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeEnabled()
    await assertOnboardingSettled(partner.userId)
  })

  test('Finland offers all three; Mollie and Stripe take Tap to Pay there', async ({ page }) => {
    const partner = await open(page, { country: 'FI', site: 'mollie' })
    for (const name of ['Mollie', 'Viva', 'Stripe']) {
      await expect(card(page, name).locator('dd').first()).toHaveText('✓')
    }
    await expect(card(page, 'Mollie').getByText('Tap to Pay on the staff phone', { exact: true })).toBeVisible()
    await expect(card(page, 'Viva').getByText('Viva.com Terminal app', { exact: true })).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Tap to Pay on the staff phone', { exact: true })).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  test('Norway has no Viva; the United States has nothing selectable', async ({ page }) => {
    const no = await open(page, { country: 'NO', site: 'mollie' })
    await expect(card(page, 'Viva').getByText('Not available in your country.')).toBeVisible()
    await expect(card(page, 'Viva').getByRole('button', { name: 'Select' })).toBeDisabled()
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeEnabled()
    await assertOnboardingSettled(no.userId)

    // A second partner needs its own login: a fresh context.
    const context = await page.context().browser()!.newContext({ ignoreHTTPSErrors: true, locale: 'en-US' })
    try {
      const other = await context.newPage()
      const us = await seedOnboardingPartner({ country: 'US', site: 'mollie' })
      await signInPartner(context, us.email, us.password)
      await other.goto(`${PARTNER_APP}/account/payments`)
      await expect(other.getByRole('heading', { name: 'Payments', exact: true })).toBeVisible()
      for (const name of ['Viva', 'Stripe']) {
        await expect(card(other, name).getByText('Not available in your country.')).toBeVisible()
        await expect(card(other, name).getByRole('button', { name: 'Select' })).toBeDisabled()
      }
      await expect(card(other, 'Mollie').locator('dd').first()).toHaveText('✗')
      await assertOnboardingSettled(us.userId)
    } finally {
      await context.close()
    }
  })

  test('without a country the page asks for it and offers nothing', async ({ page }) => {
    const partner = await open(page, { country: null, site: 'mollie' })
    await expect(page.getByText('Set your country to see which payment providers are available to you.')).toBeVisible()
    await expect(card(page, 'Viva').getByRole('button', { name: 'Select' })).toBeDisabled()
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeDisabled()
    await assertOnboardingSettled(partner.userId)
  })

  test('selecting a provider that is not ready keeps venues on the previous one and says so', async ({ page }) => {
    const partner = await open(page, { country: 'ES', connected: ['viva-verified'], selected: 'viva', site: 'viva' })
    await expect(card(page, 'Viva').getByText('Guests pay with this')).toBeVisible()

    await card(page, 'Stripe').getByRole('button', { name: 'Select' }).click()

    await expect(
      page.getByText('Stripe is selected — guests keep paying through Viva until Stripe is ready.'),
    ).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Selected', { exact: true })).toBeVisible()
    await expect(card(page, 'Viva').getByText('Guests pay with this')).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Guests pay with this')).toHaveCount(0)

    expect((await partnerRow(partner.userId)).paymentProvider).toBe('stripe')
    expect(await siteProviders(partner.userId)).toEqual(['viva'])

    // The same after a reload: the page reads the stored state, not client state.
    await page.reload()
    await expect(
      page.getByText('Stripe is selected — guests keep paying through Viva until Stripe is ready.'),
    ).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  test('selecting a ready provider flips the venues, and back', async ({ page }) => {
    const partner = await open(page, {
      country: 'ES',
      connected: ['mollie-connected', 'viva-verified'],
      selected: 'mollie',
      site: 'mollie',
    })
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()

    await card(page, 'Viva').getByRole('button', { name: 'Select' }).click()
    await expect(card(page, 'Viva').getByText('Guests pay with this')).toBeVisible()
    await expect(page.getByText(/guests keep paying through/)).toHaveCount(0)
    expect(await siteProviders(partner.userId)).toEqual(['viva'])
    expect((await partnerRow(partner.userId)).paymentProvider).toBe('viva')
    await assertOnboardingSettled(partner.userId)

    await card(page, 'Mollie').getByRole('button', { name: 'Select' }).click()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])
    await assertOnboardingSettled(partner.userId)
  })
})
