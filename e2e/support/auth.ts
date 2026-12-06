import type { APIRequestContext, BrowserContext } from '@playwright/test'
import { randomUUID } from 'crypto'
import { PARTNER_APP, USER_APP } from './env'

// Guest identities for the user app.

export const ANON_ID_KEY = 'sunbnb-anonId'

/**
 * Pin the anonymous guest identity (`localStorage['sunbnb-anonId']`, a UUID) BEFORE any page
 * script runs, so the test knows the anonId the booking will be owned by. Returns the id.
 */
export async function withAnonId(context: BrowserContext, anonId: string = randomUUID()): Promise<string> {
  await context.addInitScript(
    ([key, value]) => {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        /* about:blank and other opaque origins have no storage */
      }
    },
    [ANON_ID_KEY, anonId] as const,
  )
  return anonId
}

/** Meets the credentials policy (8+ chars, upper + lower + digit). */
export const GUEST_PASSWORD = 'E2e-Passw0rd'

/**
 * Sign a guest in with email + password through NextAuth's credentials callback, on the
 * context's own request client so the session cookie lands in the browser context. An unknown
 * email is created on first login (`validateOrCreateUser`), so use an `@e2e.sunbnb.invalid`
 * address (`guestEmail()`) — the sweep deletes those users. The login is rate-limited in memory
 * (5 per 15 min per email): log in ONCE per identity.
 */
export async function signInGuest(
  context: BrowserContext,
  email: string,
  password: string = GUEST_PASSWORD,
): Promise<void> {
  const request: APIRequestContext = context.request
  const csrf = await request.get(`${USER_APP}/api/auth/csrf`)
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const res = await request.post(`${USER_APP}/api/auth/callback/credentials`, {
    form: { csrfToken, email, password, callbackUrl: `${USER_APP}/` },
  })
  if (!res.ok()) throw new Error(`credentials sign-in failed for ${email}: HTTP ${res.status()}`)
  const session = (await (await request.get(`${USER_APP}/api/auth/session`)).json()) as {
    user?: { email?: string }
  } | null
  if (session?.user?.email?.toLowerCase() !== email.toLowerCase()) {
    throw new Error(`credentials sign-in for ${email} did not produce a session`)
  }
}

/**
 * Sign a PARTNER in to the partner app (`PARTNER_APP`, :3001) with email + password through
 * NextAuth's credentials callback, on the context's request client so the session cookie lands in
 * the browser context. Same in-memory rate limit as the guest login (5 / 15 min per email): log in
 * ONCE per identity. An unknown email would be CREATED (as a bare User, no PartnerAccount), so the
 * onboarding specs seed the partner first (`seedOnboardingPartner`).
 */
export async function signInPartner(context: BrowserContext, email: string, password: string): Promise<void> {
  const request: APIRequestContext = context.request
  const csrf = await request.get(`${PARTNER_APP}/api/auth/csrf`)
  const { csrfToken } = (await csrf.json()) as { csrfToken: string }
  const res = await request.post(`${PARTNER_APP}/api/auth/callback/credentials`, {
    form: { csrfToken, email, password, callbackUrl: `${PARTNER_APP}/` },
  })
  if (!res.ok()) throw new Error(`partner credentials sign-in failed for ${email}: HTTP ${res.status()}`)
  const session = (await (await request.get(`${PARTNER_APP}/api/auth/session`)).json()) as {
    user?: { email?: string }
  } | null
  if (session?.user?.email?.toLowerCase() !== email.toLowerCase()) {
    throw new Error(`partner credentials sign-in for ${email} did not produce a session`)
  }
}
