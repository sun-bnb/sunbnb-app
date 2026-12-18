import { describe, it, expect } from 'vitest'
import { interpretCancel, serverSaysRolledBack } from './collect-cancel-outcome'

// The floor UI may announce "Payment didn't go through" and return to the previous seat view ONLY
// when the server says the collect was rolled back. The mobile / earlier web modal treated every
// answer except 'complete' as a rollback, which claimed a rollback for a row that was still an
// occupied walk-in ('cash' / 'processing' / error).
describe('interpretCancel', () => {
  it('claims a rollback only for rolled-back', () => {
    expect(interpretCancel({ status: 'ok', paymentStatus: 'rolled-back' })).toBe('rolled-back')
  })
  it('complete means the money arrived', () => {
    expect(interpretCancel({ status: 'ok', paymentStatus: 'complete' })).toBe('complete')
  })
  it.each([
    [{ status: 'ok', paymentStatus: 'cash' }],        // still an unsettled walk-in: nothing was undone
    [{ status: 'ok', paymentStatus: 'processing' }],  // may still resolve
    [{ status: 'ok' }],
    [{ status: 'ok', paymentStatus: 'failed' }],
    [{ status: 'error', paymentStatus: 'rolled-back' }], // an error never claims a rollback
    [{ status: 'error' }],
    [null],
    [undefined],
  ])('does NOT claim a rollback for %j', (res) => {
    expect(interpretCancel(res as never)).not.toBe('rolled-back')
  })
  it('processing stays processing', () => {
    expect(interpretCancel({ status: 'ok', paymentStatus: 'processing' })).toBe('processing')
  })
})

describe('serverSaysRolledBack', () => {
  it('only an explicit rolledBack:true', () => {
    expect(serverSaysRolledBack({ status: 'error', rolledBack: true })).toBe(true)
    expect(serverSaysRolledBack({ status: 'ok', paymentStatus: 'failed' })).toBe(false)
    expect(serverSaysRolledBack({ status: 'error' })).toBe(false)
    expect(serverSaysRolledBack(null)).toBe(false)
  })
})
