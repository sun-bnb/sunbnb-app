/**
 * Release the staff BLOCK (out of service) on sunbeds that are being disabled or deleted.
 *
 * Founder decision 2026-12-17: a disabled or removed sunbed must carry no block. A block is an
 * open-ended reservation (`operationalStatus: 'blocked'`, sentinel `to`) that lasts until
 * `staff.unblock`; nothing used to clear it when the sunbed left service in the inventory editor,
 * so blocks piled up on disabled seats.
 *
 * Goes through the reservation machine (`staff.unblock`, the single sanctioned writer): the seats
 * being removed are disconnected from the block (`seatDisconnect`), and a block left with no seat
 * is deleted (`deleteRow`) — the same semantics as the manage page's single-seat Unblock.
 * Matches blocks on ANY date (not just today's window): a stale block must go too.
 *
 * Blocks ONLY. Holds, comps, walk-ins and online bookings are untouched (see callers' guards).
 * Call it BEFORE the status write / delete. Never throws: a machine refusal is logged (the disable
 * itself must not become impossible), and reported in the return value.
 */
import prisma from '@repo/data/PrismaCient'
import { applyTransition } from '@repo/data/reservation-machine-apply'

export interface ReleaseBlocksResult {
  /** Block reservations that were touched (seat disconnected or row deleted). */
  released: number
  /** Block reservations the machine refused (logged; the caller proceeds). */
  failed: number
}

export async function releaseBlocksForItems(siteId: string, itemIds: string[]): Promise<ReleaseBlocksResult> {
  const result: ReleaseBlocksResult = { released: 0, failed: 0 }
  const ids = [...new Set(itemIds)]
  if (ids.length === 0) return result

  const blocks = await prisma.reservation.findMany({
    where: { siteId, operationalStatus: 'blocked', items: { some: { id: { in: ids } } } },
    select: { id: true, items: { select: { id: true } } },
  })

  for (const block of blocks) {
    const mine = block.items.map((i) => i.id).filter((id) => ids.includes(id))
    try {
      // Subset of the block's seats -> seatDisconnect; every seat (or none left) -> deleteRow.
      const res = await applyTransition(block.id, 'staff.unblock', { itemIds: mine })
      if (res.outcome === 'applied') result.released++
      else {
        result.failed++
        console.error('[release-blocks] staff.unblock not applied', block.id, res.outcome)
      }
    } catch (err) {
      result.failed++
      console.error('[release-blocks] staff.unblock failed', block.id, err)
    }
  }
  return result
}
