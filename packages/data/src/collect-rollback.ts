/**
 * Collect rollback marker (founder decision 2026-12-17) - PURE and client-safe (no prisma).
 *
 * A staff card payment that does not succeed must leave the sunbed exactly as it was before the
 * payment was attempted. The marker (`Reservation.collectRollback`, nullable JSON) says WHAT the
 * card walk-in replaced, so the machine can undo it:
 *
 *   { v:1, mode:'delete' }                      a fresh card walk-in on free seats -> the row is deleted
 *   { v:1, mode:'restoreHold', hold:{...} }     a hold converted IN PLACE (whole) -> the hold is restored
 *   { v:1, mode:'mergeIntoHold', parentId }     a seat subset split off a hold -> the row is deleted and
 *                                               its seats reconnect to the parent hold
 *
 * WRITTEN by whoever creates the walk-in / converts the hold (the partner manage actions), in the
 * same write that creates / converts the row: `reserveWithConflictGuard({ ..., collectRollback })`
 * or the conversion's `update` / `create` data. CLEARED when the payment is confirmed
 * (`processConfirmedReservation`) or the walk-in is settled in cash (`staff.settle`).
 * NULL = legacy row: a failed collect still returns it to the unsettled walk-in.
 *
 * Only a CARD collect carries a marker: a Cash walk-in is settled at once and never needs one.
 */

export const COLLECT_ROLLBACK_VERSION = 1 as const

/** What a converted hold looked like before the conversion (the fields the conversion overwrites). */
export interface HoldSnapshot {
  /** ISO timestamp: the hold's `to` before an `until` extension. */
  to: string
  /** ISO timestamp or null (a hold has no check-in). */
  checkedInAt: string | null
  paymentAmount: number | null
  guestName: string | null
  employeeId: string | null
}

export type CollectRollback =
  | { v: typeof COLLECT_ROLLBACK_VERSION; mode: 'delete' }
  | { v: typeof COLLECT_ROLLBACK_VERSION; mode: 'restoreHold'; hold: HoldSnapshot }
  | { v: typeof COLLECT_ROLLBACK_VERSION; mode: 'mergeIntoHold'; parentId: string }

/** Marker for a fresh card walk-in on free seats. */
export const FRESH_CARD_WALKIN_ROLLBACK: CollectRollback = { v: COLLECT_ROLLBACK_VERSION, mode: 'delete' }

/** Marker for converting a hold in place (whole): pass the hold row as read BEFORE the conversion update. */
export function restoreHoldMarker(hold: {
  to: Date
  checkedInAt: Date | null
  paymentAmount: number | null
  guestName: string | null
  employeeId: string | null
}): CollectRollback {
  return {
    v: COLLECT_ROLLBACK_VERSION,
    mode: 'restoreHold',
    hold: {
      to: hold.to.toISOString(),
      checkedInAt: hold.checkedInAt ? hold.checkedInAt.toISOString() : null,
      paymentAmount: hold.paymentAmount,
      guestName: hold.guestName,
      employeeId: hold.employeeId,
    },
  }
}

/** Marker for the walk-in row split off a hold (subset conversion): its seats go back to `parentId`. */
export function mergeIntoHoldMarker(parentId: string): CollectRollback {
  return { v: COLLECT_ROLLBACK_VERSION, mode: 'mergeIntoHold', parentId }
}

/** Parse the stored JSON; anything that is not a valid v1 marker reads as "no marker" (legacy behaviour). */
export function parseCollectRollback(value: unknown): CollectRollback | null {
  if (!value || typeof value !== 'object') return null
  const m = value as Record<string, unknown>
  if (m.v !== COLLECT_ROLLBACK_VERSION) return null
  if (m.mode === 'delete') return { v: COLLECT_ROLLBACK_VERSION, mode: 'delete' }
  if (m.mode === 'mergeIntoHold' && typeof m.parentId === 'string' && m.parentId) {
    return { v: COLLECT_ROLLBACK_VERSION, mode: 'mergeIntoHold', parentId: m.parentId }
  }
  if (m.mode === 'restoreHold' && m.hold && typeof m.hold === 'object') {
    const h = m.hold as Record<string, unknown>
    if (typeof h.to !== 'string' || Number.isNaN(Date.parse(h.to))) return null
    return {
      v: COLLECT_ROLLBACK_VERSION,
      mode: 'restoreHold',
      hold: {
        to: h.to,
        checkedInAt: typeof h.checkedInAt === 'string' ? h.checkedInAt : null,
        paymentAmount: typeof h.paymentAmount === 'number' ? h.paymentAmount : null,
        guestName: typeof h.guestName === 'string' ? h.guestName : null,
        employeeId: typeof h.employeeId === 'string' ? h.employeeId : null,
      },
    }
  }
  return null
}

/** Does undoing this marker DELETE the walk-in row (vs restoring the hold on it)? */
export const rollbackDeletesRow = (m: CollectRollback): boolean => m.mode !== 'restoreHold'

/** How a rollback ended, for callers: the row is gone, merged back, or the hold is back. */
export type RollbackKind = 'deleted' | 'merged' | 'restored'
