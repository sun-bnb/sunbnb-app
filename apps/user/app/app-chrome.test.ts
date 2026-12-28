import { describe, it, expect } from 'vitest'
import { chromeForPath, type SessionStatus } from './app-chrome'

const cases: [string, SessionStatus, string][] = [
  ['/', 'loading', 'unauthenticated'],
  ['/', 'authenticated', 'unauthenticated'],
  ['/sites', 'unauthenticated', 'authenticated'],
  ['/sites/brisa-marina', 'authenticated', 'authenticated'],
  ['/tos', 'unauthenticated', 'authenticated'],
  ['/faq', 'unauthenticated', 'authenticated'],
  ['/faq', 'authenticated', 'authenticated'],
  ['/contact', 'unauthenticated', 'authenticated'],
  ['/reservations', 'unauthenticated', 'authenticated'],
  ['/demo', 'unauthenticated', 'bare'],
  ['/sites/x/pos', 'unauthenticated', 'bare'],
  ['/q/ABC123', 'unauthenticated', 'bare'],
  ['/quality', 'unauthenticated', 'authenticated'],
  ['/reservations/1/receipt', 'authenticated', 'bare'],
  ['/reservations/1/pass', 'authenticated', 'bare'],
  ['/sign-in', 'unauthenticated', 'bare'],
  ['/forgot-password', 'unauthenticated', 'bare'],
  ['/reset-password', 'unauthenticated', 'bare'],
  ['/s/alcudia', 'unauthenticated', 'bare'],
  ['/embed/x', 'unauthenticated', 'bare'],
  ['/tables/x', 'authenticated', 'bare'],
  ['/table-reservations/1', 'unauthenticated', 'bare'],
  ['/table-reservations/1', 'authenticated', 'authenticated'],
  ['/table-reservations/1', 'loading', 'authenticated'],
  ['/payment/complete', 'unauthenticated', 'bare'],
  ['/payment/complete', 'loading', 'bare'],
  ['/payment/complete', 'authenticated', 'authenticated'],
]

describe('chromeForPath', () => {
  it.each(cases)('%s (%s) -> %s', (path, status, expected) => {
    expect(chromeForPath(path, status)).toBe(expected)
  })
})
