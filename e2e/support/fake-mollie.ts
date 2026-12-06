
import type http from 'http'
import https from 'https'
import { readFileSync } from 'fs'
import path from 'path'
import { URL } from 'url'
import { REPO_ROOT } from './env'

// A fake Mollie for the onboarding run (track 036 O4). Mollie has no OAuth / onboarding sandbox,
// so the partner app's REAL authorize -> callback flow is pointed at this server through the
// non-production env seam `apps/partner/app/api/_lib/mollie-endpoints.ts` (env/onboarding.env).
//
// It implements only what the partner app calls during connect / readiness / permissions:
//   GET  /oauth2/authorize           302 back to redirect_uri (code+state | access_denied | tampered state)
//   POST /oauth2/tokens              access + refresh token (or invalid_grant)
//   GET  /v2/onboarding/me           status (control: completed | needs-data | in-review)
//   POST /v2/onboarding/me           submit -> 204, the status becomes `completed`
//   GET  /v2/profiles                one profile
//   GET  /v2/methods/all             methods, `activated` once enabled
//   POST /v2/profiles/:id/methods/:m enable a method (control: fail)
//   GET  /v2/permissions             every scope granted
// plus a control surface for the tests:  POST /__control  (merge flags)  ·  POST /__reset  ·
// GET /__requests  (everything received, secrets masked).
//
// Hosted by global setup (main process); specs reach it over HTTP through `fakeMollie`.

export const FAKE_MOLLIE_PORT = 3955
// HTTPS, with the partner app's mkcert certificate (host local.sunbnb.app): the Mollie SDK
// (`@mollie/api-client`, node-fetch + a hard-wired `https.Agent`) cannot talk to a plain-http host.
// The partner process of the onboarding run therefore runs with NODE_TLS_REJECT_UNAUTHORIZED=0
// (env/onboarding.env) — the mkcert CA is not in Node's store and the SDK's own `ca` bundle
// replaces any NODE_EXTRA_CA_CERTS.
export const FAKE_MOLLIE_ORIGIN = `https://local.sunbnb.app:${FAKE_MOLLIE_PORT}`

export interface FakeMollieControl {
  /** What the authorize endpoint does: consent, denial, or a callback carrying a different `state`. */
  authorize: 'ok' | 'denied' | 'bad-state'
  /** Token endpoint: issue tokens, or reject the code (invalid_grant). */
  token: 'ok' | 'fail'
  /** Onboarding status served until a POST /onboarding/me (submit) completes it. */
  onboarding: 'completed' | 'needs-data' | 'in-review'
  /** Enabling a payment method: succeed, or answer 422. */
  enableMethods: 'ok' | 'fail'
}

export interface FakeMollieRequest {
  method: string
  path: string
  query: Record<string, string>
  /** Form / JSON body; `client_secret` is masked. */
  body: Record<string, unknown> | null
  /** `Authorization: Bearer …` token (the fake's own, never a real one), or null. */
  bearer: string | null
}

const DEFAULTS: FakeMollieControl = { authorize: 'ok', token: 'ok', onboarding: 'completed', enableMethods: 'ok' }
const PROFILE_ID = 'pfl_e2efake01'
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
const METHODS = ['creditcard', 'ideal', 'bancontact', 'applepay', 'paypal', 'banktransfer']

export interface FakeMollieServer {
  close(): Promise<void>
}

export function startFakeMollie(): Promise<FakeMollieServer> {
  let control: FakeMollieControl = { ...DEFAULTS }
  let requests: FakeMollieRequest[] = []
  let codeSeq = 0
  let tokenSeq = 0
  let submitted = false
  const enabled = new Set<string>()

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const certDir = path.join(REPO_ROOT, 'apps', 'partner', 'certificates')
  const tls = {
    key: readFileSync(path.join(certDir, 'local.sunbnb.app-key.pem')),
    cert: readFileSync(path.join(certDir, 'local.sunbnb.app.pem')),
  }
  const server = https.createServer(tls, async (req, res) => {
    const url = new URL(req.url ?? '/', FAKE_MOLLIE_ORIGIN)
    const path = url.pathname
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const ctype = req.headers['content-type'] ?? ''
    let body: Record<string, unknown> | null = null
    if (raw) {
      try {
        body = ctype.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
      } catch {
        body = { unparsed: raw.slice(0, 200) }
      }
    }
    if (body && 'client_secret' in body) body = { ...body, client_secret: '***' }
    const auth = req.headers.authorization
    const method = req.method ?? 'GET'

    // Control surface (never recorded).
    if (path === '/__control' && method === 'POST') {
      control = { ...control, ...(body as Partial<FakeMollieControl>) }
      return json(res, 200, control)
    }
    if (path === '/__reset' && method === 'POST') {
      control = { ...DEFAULTS }
      requests = []
      submitted = false
      enabled.clear()
      return json(res, 200, control)
    }
    if (path === '/__requests' && method === 'GET') return json(res, 200, requests)

    requests.push({
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      body,
      bearer: auth?.startsWith('Bearer ') ? auth.slice(7) : null,
    })

    // ── OAuth ────────────────────────────────────────────────────────────
    if (path === '/oauth2/authorize' && method === 'GET') {
      const redirectUri = url.searchParams.get('redirect_uri')
      const state = url.searchParams.get('state') ?? ''
      if (!redirectUri) return json(res, 400, { error: 'invalid_request' })
      const back = new URL(redirectUri)
      if (control.authorize === 'denied') {
        back.searchParams.set('error', 'access_denied')
        back.searchParams.set('state', state)
      } else {
        back.searchParams.set('code', `fake_code_${++codeSeq}`)
        back.searchParams.set('state', control.authorize === 'bad-state' ? 'tampered-state' : state)
      }
      res.writeHead(302, { Location: back.toString() })
      return res.end()
    }
    if (path === '/oauth2/tokens' && method === 'POST') {
      if (control.token === 'fail') return json(res, 400, { error: 'invalid_grant', error_description: 'fake: code rejected' })
      const n = ++tokenSeq
      return json(res, 200, {
        access_token: `access_e2efake_${n}`,
        refresh_token: `refresh_e2efake_${n}`,
        token_type: 'bearer',
        expires_in: 3600,
        scope: SCOPES.join(' '),
      })
    }

    // ── API (everything below needs a bearer token) ──────────────────────
    if (path.startsWith('/v2/') && !auth?.startsWith('Bearer ')) {
      return json(res, 401, { status: 401, title: 'Unauthorized Request', detail: 'Missing authentication' })
    }
    const links = (self: string) => ({
      self: { href: `${FAKE_MOLLIE_ORIGIN}/v2/${self}`, type: 'application/hal+json' },
      previous: null,
      next: null,
      documentation: { href: 'https://docs.mollie.com', type: 'text/html' },
    })

    if (path === '/v2/onboarding/me') {
      if (method === 'POST') {
        submitted = true
        res.writeHead(204)
        return res.end()
      }
      const status = submitted ? 'completed' : control.onboarding
      return json(res, 200, {
        resource: 'onboarding',
        name: 'E2E Fake Organization',
        signedUpAt: '2026-01-01T00:00:00+00:00',
        status,
        canReceivePayments: status === 'completed',
        canReceiveSettlements: status === 'completed',
        _links: { self: { href: `${FAKE_MOLLIE_ORIGIN}/v2/onboarding/me`, type: 'application/hal+json' } },
      })
    }
    if (path === '/v2/profiles' && method === 'GET') {
      return json(res, 200, {
        count: 1,
        _embedded: {
          profiles: [
            {
              resource: 'profile',
              id: PROFILE_ID,
              mode: 'test',
              name: 'E2E Fake Profile',
              website: 'https://example.invalid',
              email: 'fake@example.invalid',
              phone: '+31600000000',
              status: 'verified',
              createdAt: '2026-01-01T00:00:00+00:00',
              _links: { self: { href: `${FAKE_MOLLIE_ORIGIN}/v2/profiles/${PROFILE_ID}`, type: 'application/hal+json' } },
            },
          ],
        },
        _links: links('profiles'),
      })
    }
    const enable = path.match(/^\/v2\/profiles\/[^/]+\/methods\/([a-z]+)$/)
    if (enable && method === 'POST') {
      if (control.enableMethods === 'fail') {
        return json(res, 422, { status: 422, title: 'Unprocessable Entity', detail: 'fake: method cannot be enabled' })
      }
      enabled.add(enable[1])
      return json(res, 201, {
        resource: 'method',
        id: enable[1],
        description: enable[1],
        _links: { self: { href: `${FAKE_MOLLIE_ORIGIN}${path}`, type: 'application/hal+json' } },
      })
    }
    if (path === '/v2/methods/all' && method === 'GET') {
      return json(res, 200, {
        count: METHODS.length,
        _embedded: {
          methods: METHODS.map((id) => ({
            resource: 'method',
            id,
            description: id,
            status: enabled.has(id) ? 'activated' : 'not-activated',
          })),
        },
        _links: links('methods/all'),
      })
    }
    if (path === '/v2/permissions' && method === 'GET') {
      return json(res, 200, {
        count: SCOPES.length,
        _embedded: { permissions: SCOPES.map((id) => ({ resource: 'permission', id, description: id, granted: true })) },
        _links: links('permissions'),
      })
    }

    return json(res, 404, { status: 404, title: 'Not Found', detail: `fake Mollie: ${method} ${path} is not implemented` })
  })

  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) =>
      reject(
        new Error(
          err.code === 'EADDRINUSE'
            ? `[e2e] port ${FAKE_MOLLIE_PORT} (fake Mollie) is already in use — stop whatever listens on it`
            : err.message,
        ),
      ),
    )
    server.listen(FAKE_MOLLIE_PORT, () =>
      resolve({
        close: () => new Promise<void>((done) => server.close(() => done())),
      }),
    )
  })
}

/** One call to the fake over HTTPS (self-signed for Node: certificate checks are skipped on purpose). */
function call(method: 'GET' | 'POST', pathname: string, body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = https.request(
      `${FAKE_MOLLIE_ORIGIN}${pathname}`,
      {
        method,
        rejectUnauthorized: false,
        headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (err) {
            reject(err)
          }
        })
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

/** Test-side handle: every call goes over HTTPS to the server hosted by global setup. */
export const fakeMollie = {
  profileId: PROFILE_ID,
  async reset(): Promise<void> {
    await call('POST', '/__reset')
  },
  async set(flags: Partial<FakeMollieControl>): Promise<void> {
    await call('POST', '/__control', flags)
  },
  async requests(): Promise<FakeMollieRequest[]> {
    return (await call('GET', '/__requests')) as FakeMollieRequest[]
  },
}
