import dayjs from 'dayjs'
import { formatSeatId } from '@repo/data/seat-label'

/**
 * Pure helpers for the pay-step order summary (`ReservationItem.tsx`). Kept free of React and
 * next-intl so the date / count / label rules are unit-testable.
 */

type DateInput = Date | string | number | null | undefined

/** True when both ends are a valid date on the same calendar day. */
export function isSameDay(from: DateInput, to: DateInput): boolean {
  const a = dayjs(from)
  const b = dayjs(to)
  return a.isValid() && b.isValid() && a.isSame(b, 'day')
}

/**
 * Days booked. The range is inclusive of both ends (a booking from the 6th to the 6th is one
 * day), so 6th to 8th is three. Never below 1; null when a date is missing or invalid.
 */
export function stayDays(from: DateInput, to: DateInput): number | null {
  const a = dayjs(from)
  const b = dayjs(to)
  if (!from || !to || !a.isValid() || !b.isValid()) return null
  return Math.max(1, b.startOf('day').diff(a.startOf('day'), 'day') + 1)
}

/** Display labels of the booked sunbeds, via the app's one seat formatter (`formatSeatId`). */
export function sunbedLabels(
  items: { number: number; seatLabel?: string | null }[] | null | undefined,
): string[] {
  return (items ?? []).map((item) => formatSeatId(item))
}

const DATE_FORMAT = 'ddd, D MMM YYYY'

/** One date when the booking is a single day, otherwise "from – to". Empty for invalid input. */
export function formatStay(from: DateInput, to: DateInput): string {
  const a = dayjs(from)
  if (!from || !a.isValid()) return ''
  if (!to || !dayjs(to).isValid() || isSameDay(from, to)) return a.format(DATE_FORMAT)
  return `${a.format(DATE_FORMAT)} – ${dayjs(to).format(DATE_FORMAT)}`
}

/** The € amount shown on the pay step: always two decimals, e.g. `20.00 €`. */
export function formatEuro(amount: number): string {
  return `${amount.toFixed(2)} €`
}
