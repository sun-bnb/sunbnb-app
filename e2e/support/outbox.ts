import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import path from 'path'
import { outboxFile } from './env'

// The JSONL email outbox written by the apps when EMAIL_OUTBOX_FILE is set
// (packages/data/src/email.ts): one `{ to, subject, at }` line per email, nothing is sent.

export interface OutboxEmail {
  to: string
  subject: string
  at: string
}

export function readOutbox(): OutboxEmail[] {
  const file = outboxFile()
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as OutboxEmail)
}

export function emailsTo(to: string, subject?: RegExp): OutboxEmail[] {
  return readOutbox().filter(
    (m) => m.to.toLowerCase() === to.toLowerCase() && (!subject || subject.test(m.subject)),
  )
}

/** Empty the outbox. Global setup only — tests run in parallel and must filter by recipient. */
export function clearOutbox(): void {
  const file = outboxFile()
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, '')
}

export const CONFIRMATION_SUBJECT = /^Booking Confirmed/
export const RENTAL_CONFIRMATION_SUBJECT = /^Equipment Rental Confirmed/
