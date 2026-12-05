import { randomBytes } from 'crypto'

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

/** A unique guest email on the sweepable `@e2e.sunbnb.invalid` domain. */
export function guestEmail(label = 'guest'): string {
  return `${label}-${RUN}${WORKER}${(seq++).toString(36)}${random(4)}@${E2E_GUEST_EMAIL_DOMAIN}`
}
