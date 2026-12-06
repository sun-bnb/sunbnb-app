/**
 * Single resolver for every Mollie host the partner app talks to.
 *
 * Defaults are the real hosts. Outside production they can be overridden so the
 * onboarding e2e suite can point the real authorize -> callback flow at a fake
 * Mollie server (Mollie has no OAuth/onboarding sandbox):
 *   MOLLIE_AUTHORIZE_URL   full authorize URL (default https://my.mollie.com/oauth2/authorize)
 *   MOLLIE_TOKEN_URL       full token URL     (default https://api.mollie.com/oauth2/tokens)
 *   MOLLIE_API_BASE_URL    API base incl. /v2 (default https://api.mollie.com/v2)
 * In production the overrides are ignored even when set. Read at call time.
 */

import { isTestMode } from '@repo/data/env'

export interface MollieEndpoints {
  authorizeUrl: string
  tokenUrl: string
  /** API base including the version segment, no trailing slash. */
  apiBase: string
}

export function mollieEndpoints(): MollieEndpoints {
  const allowOverride = isTestMode()
  const pick = (name: string, fallback: string) =>
    (allowOverride && process.env[name]?.trim()) || fallback
  return {
    authorizeUrl: pick('MOLLIE_AUTHORIZE_URL', 'https://my.mollie.com/oauth2/authorize'),
    tokenUrl: pick('MOLLIE_TOKEN_URL', 'https://api.mollie.com/oauth2/tokens'),
    apiBase: pick('MOLLIE_API_BASE_URL', 'https://api.mollie.com/v2').replace(/\/+$/, ''),
  }
}

/** Options for `createMollieClient` so the SDK follows the resolved API base. */
export function mollieClientOptions(accessToken: string) {
  return { accessToken, apiEndpoint: `${mollieEndpoints().apiBase}/` }
}
