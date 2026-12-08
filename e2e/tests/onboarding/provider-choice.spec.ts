import type { Locator, Page } from '@playwright/test'
import { test, expect } from '../../fixtures'
import { PARTNER_APP } from '../../support/env'
import { fakeMollie } from '../../support/fake-mollie'
import { e2eId } from '../../support/ids'
import { prisma } from '../../support/prisma'
import { signInPartner } from '../../support/auth'
import { assertOnboardingSettled } from '../../support/invariants'
import { partnerRow, seedOnboardingPartner, siteProviders, type SeedOnboardingPartnerInput } from '../../support/onboarding'

// onboarding / provider choice — `/account/payments` (apps/partner/app/account/payments): the
// options follow `PartnerAccount.country` (`availability.ts`); the SELECTED provider is stored at
// once, the EFFECTIVE one (`Site.paymentProvider`) only flips when the selection is ready.
// Viva is PARKED (2026-12-08, `PARKED_PROVIDERS`): the hub offers Mollie and Stripe only. Mollie has
// no in-person card payment anywhere ("Card at the lounger" = None); only Stripe shows Tap to Pay.

const card = (page: Page, name: string): Locator =>
  page.locator('.card', { has: page.getByRole('heading', { name, exact: true }) })

async function open(page: Page, input: SeedOnboardingPartnerInput) {
  const partner = await seedOnboardingPartner(input)
  await signInPartner(page.context(), partner.email, partner.password)
  await page.goto(`${PARTNER_APP}/account/payments`)
  await expect(page.getByRole('heading', { name: 'Payments', exact: true })).toBeVisible()
  return partner
}

const names = (page: Page) => page.getByRole('heading', { level: 2 }).allTextContents()

test.describe('provider choice', () => {
  test('Spain offers Mollie and Stripe only, no Viva; Mollie has no card at the lounger, Stripe has Tap to Pay', async ({ page }) => {
    const partner = await open(page, { country: 'ES', site: 'mollie' })
    expect(await names(page), 'exactly the two offered providers, in order').toEqual(['Mollie', 'Stripe'])
    await expect(page.locator('body')).not.toContainText(/viva/i)
    for (const name of ['Mollie', 'Stripe']) {
      await expect(card(page, name).locator('dd').first()).toHaveText('✓')
    }
    await expect(card(page, 'Mollie').getByText('None', { exact: true })).toBeVisible()
    await expect(card(page, 'Mollie').getByText(/Tap to Pay/)).toHaveCount(0)
    await expect(card(page, 'Stripe').getByText('Tap to Pay on the staff phone', { exact: true })).toBeVisible()
    // Legacy default selection = Mollie, not connected: the setup banner, not the switch banner.
    await expect(card(page, 'Mollie').getByText('Selected', { exact: true })).toBeVisible()
    await expect(page.getByText('Finish setting up Mollie so guests can pay online.')).toBeVisible()
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeEnabled()
    await assertOnboardingSettled(partner.userId)
  })

  test('Finland offers Mollie and Stripe only; Mollie reads None for the card at the lounger (no longer Tap to Pay)', async ({ page }) => {
    const partner = await open(page, { country: 'FI', site: 'mollie' })
    expect(await names(page)).toEqual(['Mollie', 'Stripe'])
    await expect(page.locator('body')).not.toContainText(/viva/i)
    for (const name of ['Mollie', 'Stripe']) {
      await expect(card(page, name).locator('dd').first()).toHaveText('✓')
    }
    await expect(card(page, 'Mollie').getByText('None', { exact: true })).toBeVisible()
    await expect(card(page, 'Mollie').getByText(/Tap to Pay/)).toHaveCount(0)
    await expect(card(page, 'Stripe').getByText('Tap to Pay on the staff phone', { exact: true })).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  test('Norway: both offered, no card at the lounger on either; the United States has nothing selectable', async ({ page }) => {
    const no = await open(page, { country: 'NO', site: 'mollie' })
    expect(await names(page)).toEqual(['Mollie', 'Stripe'])
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeEnabled()
    await expect(card(page, 'Stripe').getByText('None', { exact: true })).toBeVisible()
    await expect(card(page, 'Mollie').getByText('None', { exact: true })).toBeVisible()
    await assertOnboardingSettled(no.userId)

    // A second partner needs its own login: a fresh context.
    const context = await page.context().browser()!.newContext({ ignoreHTTPSErrors: true, locale: 'en-US' })
    try {
      const other = await context.newPage()
      const us = await seedOnboardingPartner({ country: 'US', site: 'mollie' })
      await signInPartner(context, us.email, us.password)
      await other.goto(`${PARTNER_APP}/account/payments`)
      await expect(other.getByRole('heading', { name: 'Payments', exact: true })).toBeVisible()
      await expect(card(other, 'Stripe').getByText('Not available in your country.')).toBeVisible()
      await expect(card(other, 'Stripe').getByRole('button', { name: 'Select' })).toBeDisabled()
      await expect(card(other, 'Mollie').locator('dd').first()).toHaveText('✗')
      await expect(other.locator('body')).not.toContainText(/viva/i)
      await assertOnboardingSettled(us.userId)
    } finally {
      await context.close()
    }
  })

  test('without a country the page asks for it and offers nothing', async ({ page }) => {
    const partner = await open(page, { country: null, site: 'mollie' })
    await expect(page.getByText('Set your country to see which payment providers are available to you.')).toBeVisible()
    await expect(card(page, 'Stripe').getByRole('button', { name: 'Select' })).toBeDisabled()
    await expect(page.locator('body')).not.toContainText(/viva/i)
    await assertOnboardingSettled(partner.userId)
  })

  test('selecting a provider that is not ready keeps venues on the previous one and says so', async ({ page }) => {
    const partner = await open(page, { country: 'ES', connected: ['mollie-connected'], selected: 'mollie', site: 'mollie' })
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()

    await card(page, 'Stripe').getByRole('button', { name: 'Select' }).click()

    await expect(
      page.getByText('Stripe is selected — guests keep paying through Mollie until Stripe is ready.'),
    ).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Selected', { exact: true })).toBeVisible()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Guests pay with this')).toHaveCount(0)

    expect((await partnerRow(partner.userId)).paymentProvider).toBe('stripe')
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])

    // The same after a reload: the page reads the stored state, not client state.
    await page.reload()
    await expect(
      page.getByText('Stripe is selected — guests keep paying through Mollie until Stripe is ready.'),
    ).toBeVisible()
    await assertOnboardingSettled(partner.userId)
  })

  test('a partner connected to BOTH Mollie and Stripe switches in both directions with one click, all venues flip at once', async ({
    page,
  }) => {
    const partner = await open(page, {
      country: 'ES',
      connected: ['mollie-connected', 'stripe-ready'],
      selected: 'mollie',
      site: 'mollie',
    })
    // A second venue: "all their venues flip".
    const first = await prisma.site.findFirstOrThrow({ where: { userId: partner.userId } })
    const second = e2eId()
    await prisma.site.create({
      data: {
        id: second,
        userId: partner.userId,
        name: `E2E Onboarding Beach ${second.slice(-5)}`,
        locationLat: first.locationLat,
        locationLng: first.locationLng,
        status: 'active',
        timeZone: first.timeZone,
        type: 'unpaid',
        vat: first.vat,
        paymentProvider: 'mollie',
      },
    })
    await page.reload()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()

    await card(page, 'Stripe').getByRole('button', { name: 'Select' }).click()
    await expect(card(page, 'Stripe').getByText('Guests pay with this')).toBeVisible()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toHaveCount(0)
    await expect(page.getByText(/guests keep paying through/)).toHaveCount(0)
    expect(await siteProviders(partner.userId)).toEqual(['stripe', 'stripe'])
    expect((await partnerRow(partner.userId)).paymentProvider).toBe('stripe')
    await assertOnboardingSettled(partner.userId)

    await card(page, 'Mollie').getByRole('button', { name: 'Select' }).click()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
    await expect(card(page, 'Stripe').getByText('Guests pay with this')).toHaveCount(0)
    expect(await siteProviders(partner.userId)).toEqual(['mollie', 'mollie'])
    expect((await partnerRow(partner.userId)).paymentProvider).toBe('mollie')
    await assertOnboardingSettled(partner.userId)

    // And it sticks across a reload (the hub reads the stored state).
    await page.reload()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
  })

  test('onboarding the second provider while staying on the first keeps venues on the first until it is ready, then flips', async ({
    page,
  }) => {
    await fakeMollie.reset()
    // Stripe is ready and carries the venue; Mollie is the one being onboarded.
    const partner = await open(page, { country: 'ES', connected: ['stripe-ready'], selected: 'stripe', site: 'stripe' })
    await fakeMollie.reset()
    await expect(card(page, 'Stripe').getByText('Guests pay with this')).toBeVisible()

    // The partner picks Mollie (not connected): the venue stays on Stripe and says so.
    await card(page, 'Mollie').getByRole('button', { name: 'Select' }).click()
    await expect(
      page.getByText('Mollie is selected — guests keep paying through Stripe until Mollie is ready.'),
    ).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['stripe'])
    await assertOnboardingSettled(partner.userId)

    // Mid-way (Mollie connect page open, nothing connected yet) nothing has moved.
    await page.goto(`${PARTNER_APP}/account/mollie`)
    await expect(page.getByText('Not connected', { exact: true })).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['stripe'])

    // Mollie becomes ready (the fake authorization server): the venue flips to the selection.
    await page.getByRole('link', { name: 'Connect Mollie account' }).click()
    await page.waitForURL(/\/account\/mollie\?success=true/)
    await expect(page.getByText('Ready', { exact: true })).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])

    await page.goto(`${PARTNER_APP}/account/payments`)
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
    await expect(page.getByText(/guests keep paying through/)).toHaveCount(0)
    await assertOnboardingSettled(partner.userId)
  })

  test('a partner who stored Viva before it was parked sees Mollie and Stripe with none selected, and can pick a ready one', async ({
    page,
  }) => {
    const partner = await open(page, {
      country: 'ES',
      connected: ['mollie-connected', 'viva-verified'],
      selected: 'viva',
      site: 'viva',
    })
    expect(await names(page)).toEqual(['Mollie', 'Stripe'])
    await expect(page.locator('body')).not.toContainText(/viva/i)
    await expect(page.getByText('Selected', { exact: true })).toHaveCount(0)
    await expect(page.getByText('Guests pay with this')).toHaveCount(0)

    await card(page, 'Mollie').getByRole('button', { name: 'Select' }).click()
    await expect(card(page, 'Mollie').getByText('Guests pay with this')).toBeVisible()
    expect(await siteProviders(partner.userId)).toEqual(['mollie'])
    expect((await partnerRow(partner.userId)).paymentProvider).toBe('mollie')
    await assertOnboardingSettled(partner.userId)
  })
})
