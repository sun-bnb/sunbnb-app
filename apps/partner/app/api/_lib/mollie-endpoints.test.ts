import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@repo/data/env', () => ({ isTestMode: vi.fn() }))
vi.mock('@mollie/api-client', () => ({ default: vi.fn(() => ({})) }))
vi.mock('@repo/data/mollie-tokens', () => ({ getValidMollieToken: vi.fn() }))

import createMollieClient from '@mollie/api-client'
import { isTestMode } from '@repo/data/env'
import { mollieEndpoints, mollieClientOptions } from './mollie-endpoints'
import { buildAuthorizationUrl, exchangeCodeForTokens, fetchMollieProfile, bootstrapMollieAccount } from './mollie'
import { fetchMollieGrantedScopes } from './mollie-permissions'

const FAKE = 'http://127.0.0.1:4545'
const VARS = ['MOLLIE_AUTHORIZE_URL', 'MOLLIE_TOKEN_URL', 'MOLLIE_API_BASE_URL'] as const

function setOverrides() {
  process.env.MOLLIE_AUTHORIZE_URL = `${FAKE}/oauth2/authorize`
  process.env.MOLLIE_TOKEN_URL = `${FAKE}/oauth2/tokens`
  process.env.MOLLIE_API_BASE_URL = `${FAKE}/v2/`
}

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => '' } as unknown as Response
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(isTestMode).mockReturnValue(true)
  process.env.MOLLIE_CLIENT_ID = 'app_x'
  process.env.MOLLIE_CLIENT_SECRET = 's'
  for (const v of VARS) delete process.env[v]
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const v of VARS) delete process.env[v]
})

describe('mollieEndpoints', () => {
  it('defaults to the real Mollie hosts', () => {
    expect(mollieEndpoints()).toEqual({
      authorizeUrl: 'https://my.mollie.com/oauth2/authorize',
      tokenUrl: 'https://api.mollie.com/oauth2/tokens',
      apiBase: 'https://api.mollie.com/v2',
    })
  })

  it('applies the env overrides outside production (trailing slash trimmed)', () => {
    setOverrides()
    expect(mollieEndpoints()).toEqual({
      authorizeUrl: `${FAKE}/oauth2/authorize`,
      tokenUrl: `${FAKE}/oauth2/tokens`,
      apiBase: `${FAKE}/v2`,
    })
  })

  it('ignores every override in production even when set', () => {
    vi.mocked(isTestMode).mockReturnValue(false)
    setOverrides()
    expect(mollieEndpoints()).toEqual({
      authorizeUrl: 'https://my.mollie.com/oauth2/authorize',
      tokenUrl: 'https://api.mollie.com/oauth2/tokens',
      apiBase: 'https://api.mollie.com/v2',
    })
  })

  it('treats a blank override as unset', () => {
    process.env.MOLLIE_TOKEN_URL = '  '
    expect(mollieEndpoints().tokenUrl).toBe('https://api.mollie.com/oauth2/tokens')
  })

  it('points the SDK client at the resolved base', () => {
    setOverrides()
    expect(mollieClientOptions('t')).toEqual({ accessToken: 't', apiEndpoint: `${FAKE}/v2/` })
  })
})

describe('call sites use the resolved endpoints', () => {
  beforeEach(setOverrides)

  it('authorize URL', () => {
    expect(buildAuthorizationUrl('st', 'http://x/cb').startsWith(`${FAKE}/oauth2/authorize?`)).toBe(true)
  })

  it('token exchange', async () => {
    vi.mocked(fetch).mockResolvedValue(ok({ access_token: 'a', refresh_token: 'r', expires_in: 1 }))
    await exchangeCodeForTokens('c', 'http://x/cb')
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(`${FAKE}/oauth2/tokens`)
  })

  it('profile fetch hits onboarding and profiles on the fake base', async () => {
    vi.mocked(fetch).mockResolvedValue(ok({ status: 'completed', _embedded: { profiles: [{ id: 'pfl_1' }] } }))
    const res = await fetchMollieProfile('tok')
    expect(vi.mocked(fetch).mock.calls.map((c) => c[0])).toEqual([
      `${FAKE}/v2/onboarding/me`,
      `${FAKE}/v2/profiles?limit=1`,
    ])
    expect(res).toEqual({ profileId: 'pfl_1', onboardingStatus: 'completed' })
  })

  it('permissions lookup', async () => {
    vi.mocked(fetch).mockResolvedValue(ok({ _embedded: { permissions: [] } }))
    await fetchMollieGrantedScopes('tok').catch(() => {})
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(`${FAKE}/v2/permissions`)
  })

  it('bootstrap builds its SDK client against the fake base', async () => {
    vi.mocked(createMollieClient).mockReturnValue({
      onboarding: { get: vi.fn().mockResolvedValue({ status: 'completed' }) },
      profiles: { page: vi.fn().mockResolvedValue([]) },
    } as any)
    await bootstrapMollieAccount('tok', 'u1', { profileId: null })
    expect(createMollieClient).toHaveBeenCalledWith({ accessToken: 'tok', apiEndpoint: `${FAKE}/v2/` })
  })
})
