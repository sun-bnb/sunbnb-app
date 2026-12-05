import { appendFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { Resend } from 'resend'

let _resend: Resend | null = null

function getResend(): Resend {
  if (!_resend) {
    const key = process.env.RESEND_API_KEY
    if (!key) throw new Error('RESEND_API_KEY is not set')
    _resend = new Resend(key)
  }
  return _resend
}

const FROM_EMAIL = 'Sunbnb <noreply@sunbnb.app>'

/**
 * Test seam (track 036): with `EMAIL_OUTBOX_FILE` set outside production, an email is appended
 * to that file as one JSON line `{ to, subject, at }` instead of being sent, so the e2e suite can
 * assert "exactly one confirmation" without Resend. Null (= send for real) without the variable
 * and always in production, whatever the variable says.
 */
export function emailOutboxFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = env.EMAIL_OUTBOX_FILE
  if (!file) return null
  if (env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production') return null
  return file
}

export async function sendEmail({
  to,
  subject,
  html,
}: {
  to: string
  subject: string
  html: string
}) {
  const outbox = emailOutboxFile()
  if (outbox) {
    mkdirSync(dirname(outbox), { recursive: true })
    appendFileSync(outbox, JSON.stringify({ to, subject, at: new Date().toISOString() }) + '\n')
    return { id: `outbox_${Date.now()}` }
  }

  const { data, error } = await getResend().emails.send({
    from: FROM_EMAIL,
    to,
    subject,
    html,
  })

  if (error) {
    console.error('Failed to send email:', error)
    throw new Error(`Email send failed: ${error.message}`)
  }

  return data
}
