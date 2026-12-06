import { randomBytes } from 'crypto'
import { isRemote } from './env'

// e2e row ids: `ce2e` + 21 lowercase alphanumerics = 25 chars, CUID-shaped, because the apps
// validate entity ids (`isValidEntityId`: /^c[a-z0-9]{24,}$/). The `ce2e` prefix is what the
// sweep deletes by, so every row the suite creates MUST get its id here.
// Layout: ce2e | run stamp (8, base36 ms) | worker (2) | sequence (4) | random (7).

export const E2E_ID_PREFIX = 'ce2e'
export const E2E_GUEST_EMAIL_DOMAIN = 'e2e.sunbnb.invalid'

const RUN = Date.now().toString(36).padStart(8, '0').slice(-8)
const WORKER = Number(process.env.TEST_WORKER_INDEX ?? '0')
  .toString(36)
  .padStart(2, '0')
  .slice(-2)
let seq = 0

function random(n: number): string {
  let out = ''
  for (const byte of randomBytes(n)) out += (byte % 36).toString(36)
  return out
}

/** A fresh 25-char `ce2e…` id, unique per worker and run. */
export function e2eId(): string {
  const n = (seq++).toString(36).padStart(4, '0').slice(-4)
  return `${E2E_ID_PREFIX}${RUN}${WORKER}${n}${random(7)}`
}

// On the DEPLOYED test environment the apps really send email through Resend. `@e2e.sunbnb.invalid`
// would hard-bounce from the platform's own sender domain, so there guests use Resend's documented
// test inbox (`delivered+<label>@resend.dev`: accepted, delivered nowhere, no bounce). The
// `delivered+ce2e-` prefix keeps them unmistakably ours for the sweep. `E2E_GUEST_EMAILS=invalid`
// forces the `.invalid` domain on the test target too.
const RESEND_TEST_INBOX = isRemote() && process.env.E2E_GUEST_EMAILS !== 'invalid'
const RESEND_PREFIX = `delivered+${E2E_ID_PREFIX}-`

/** Prisma `where` matching exactly the guest users this suite makes (either address style). */
export const e2eGuestEmailWhere = {
  OR: [
    { email: { endsWith: `@${E2E_GUEST_EMAIL_DOMAIN}` } },
    { email: { startsWith: RESEND_PREFIX, endsWith: '@resend.dev' } },
  ],
}

/** A unique, sweepable guest email (`@e2e.sunbnb.invalid`, or Resend's test inbox on the test target). */
export function guestEmail(label = 'guest'): string {
  const local = `${label}-${RUN}${WORKER}${(seq++).toString(36)}${random(4)}`
  return RESEND_TEST_INBOX ? `${RESEND_PREFIX}${local}@resend.dev` : `${local}@${E2E_GUEST_EMAIL_DOMAIN}`
}
