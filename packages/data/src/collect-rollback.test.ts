import { describe, it, expect } from 'vitest'
import {
  FRESH_CARD_WALKIN_ROLLBACK, mergeIntoHoldMarker, restoreHoldMarker, parseCollectRollback, rollbackDeletesRow,
} from './collect-rollback'

describe('collect rollback marker', () => {
  it('round-trips every mode through JSON (what the column stores)', () => {
    const hold = restoreHoldMarker({
      to: new Date('2026-12-20T21:59:59.999Z'), checkedInAt: null, paymentAmount: 0, guestName: 'Ana', employeeId: 'emp1',
    })
    for (const m of [FRESH_CARD_WALKIN_ROLLBACK, hold, mergeIntoHoldMarker('res_parent')]) {
      expect(parseCollectRollback(JSON.parse(JSON.stringify(m)))).toEqual(m)
    }
  })

  it('NULL, JSON null, garbage and an unknown version all read as "no marker" (legacy behaviour)', () => {
    for (const v of [null, undefined, 'x', 3, [], {}, { v: 2, mode: 'delete' }, { v: 1, mode: 'nope' },
      { v: 1, mode: 'mergeIntoHold' }, { v: 1, mode: 'mergeIntoHold', parentId: '' },
      { v: 1, mode: 'restoreHold' }, { v: 1, mode: 'restoreHold', hold: { to: 'not a date' } }]) {
      expect(parseCollectRollback(v)).toBeNull()
    }
  })

  it('only restoreHold keeps the row; the other modes delete it', () => {
    expect(rollbackDeletesRow(FRESH_CARD_WALKIN_ROLLBACK)).toBe(true)
    expect(rollbackDeletesRow(mergeIntoHoldMarker('p'))).toBe(true)
    expect(rollbackDeletesRow(restoreHoldMarker({ to: new Date(), checkedInAt: null, paymentAmount: null, guestName: null, employeeId: null }))).toBe(false)
  })
})
