import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const send = vi.fn(async () => ({ data: { id: 'resend_1' }, error: null }))
vi.mock('resend', () => ({
  Resend: class {
    emails = { send }
  },
}))

import { emailOutboxFile, sendEmail } from './email'

describe('emailOutboxFile', () => {
  it('is off without the variable', () => {
    expect(emailOutboxFile({})).toBeNull()
  })

  it('is on outside production', () => {
    expect(emailOutboxFile({ EMAIL_OUTBOX_FILE: '/tmp/x.jsonl', NODE_ENV: 'development' })).toBe('/tmp/x.jsonl')
  })

  it('is always off in production, whatever the variable says', () => {
    expect(emailOutboxFile({ EMAIL_OUTBOX_FILE: '/tmp/x.jsonl', NODE_ENV: 'production' })).toBeNull()
    expect(
      emailOutboxFile({ EMAIL_OUTBOX_FILE: '/tmp/x.jsonl', NODE_ENV: 'development', VERCEL_ENV: 'production' }),
    ).toBeNull()
  })
})

describe('sendEmail outbox seam', () => {
  const dir = mkdtempSync(join(tmpdir(), 'email-outbox-'))
  afterEach(() => {
    vi.unstubAllEnvs()
    send.mockClear()
    rmSync(dir, { recursive: true, force: true })
  })

  it('appends one JSON line per email and does not call Resend', async () => {
    const file = join(dir, 'nested', 'outbox.jsonl')
    vi.stubEnv('EMAIL_OUTBOX_FILE', file)
    vi.stubEnv('NODE_ENV', 'test')

    const a = await sendEmail({ to: 'a@example.com', subject: 'One', html: '<p>1</p>' })
    await sendEmail({ to: 'b@example.com', subject: 'Two', html: '<p>2</p>' })

    expect(a?.id).toMatch(/^outbox_/)
    expect(send).not.toHaveBeenCalled()
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.map((l) => [l.to, l.subject])).toEqual([
      ['a@example.com', 'One'],
      ['b@example.com', 'Two'],
    ])
    expect(Number.isNaN(Date.parse(lines[0].at))).toBe(false)
    expect(lines[0].html).toBeUndefined()
  })

  it('sends through Resend when the variable is unset', async () => {
    vi.stubEnv('EMAIL_OUTBOX_FILE', '')
    vi.stubEnv('RESEND_API_KEY', 're_test')
    await sendEmail({ to: 'a@example.com', subject: 'One', html: '<p>1</p>' })
    expect(send).toHaveBeenCalledTimes(1)
  })
})
