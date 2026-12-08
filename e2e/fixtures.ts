import { test as base, expect } from '@playwright/test'
import { PARTNER_APP, USER_APP } from './support/env'

// Shared fixtures for the e2e layer. Specs import `test` / `expect` from HERE, not from
// `@playwright/test` directly, so every test gets the cookie-banner dismiss and the
// uncaught-error collector for free.

type Fixtures = {
  // Uncaught exceptions thrown by the page during the test. Assert this stays empty for a
  // clean boot. Preferred over asserting zero console.error, which is noisy on Next dev.
  pageErrors: string[]
}

export const test = base.extend<Fixtures>({
  pageErrors: async ({ page }, use) => {
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message))
    await use(errors)
  },

  // Auto-dismiss the cookie banner once the first navigation has happened — mirrors
  // handle.mjs openApp(): best-effort click on the "OK" button, swallow if it's not there.
  page: async ({ page }, use) => {
    const dismissCookie = async () => {
      // Banner copy changed over time ("OK" → "Decline / Accept all"). Decline
      // is the privacy-preserving default for automated runs.
      for (const name of ['Decline', 'OK']) {
        try {
          await page.getByRole('button', { name, exact: true }).click({ timeout: 1500 })
          return
        } catch {
          /* try next label / banner absent */
        }
      }
    }
    page.on('load', () => void dismissCookie())
    // The banner can mount AFTER the load event (seen on the deployed test environment, where
    // hydration is slower) and then sits over bottom buttons. So the consent is ANSWERED before any
    // page loads: the banner reads the `cookie_consent` cookie (packages/ui/src/cookie-consent.tsx)
    // and never renders. `essential-only` = declined, the privacy-preserving answer. (A locator
    // handler that clicked the banner whenever it appeared was tried on 2026-12-08: it broke the
    // food-order spec on the test environment — the menu opened under a pending click.) The
    // load-time click above stays as a fallback for a context that lost the cookie.
    await page.context().addCookies(
      [USER_APP, PARTNER_APP].map((url) => ({ name: 'cookie_consent', value: 'essential-only', url })),
    )
    // `next dev` mounts its dev-tools overlay (<nextjs-portal>, bottom-left, with an "N Issues"
    // badge once the page logs an error). It is not part of the product and it intercepts
    // pointer events over whatever sits in that corner (the POS RESERVE button, the manage
    // worker button) — hide it before any page script runs.
    await page.addInitScript(() => {
      const hide = () => {
        const style = document.createElement('style')
        style.textContent = 'nextjs-portal { display: none !important; pointer-events: none !important; }'
        document.documentElement.appendChild(style)
      }
      if (document.documentElement) hide()
      else document.addEventListener('DOMContentLoaded', hide)
    })
    await use(page)
  },
})

export { expect }
