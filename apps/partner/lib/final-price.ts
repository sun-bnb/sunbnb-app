import { venuePriceFromFinal } from '@repo/data/guest-fee'

/** Minimal shape of a resolved service fee row (matches `ServiceFee` in the site context). */
export interface FeeRow {
  serviceCode: string
  chargeType?: string | null
  feeAmount?: number | null
}

/**
 * The per-payment fixed Sunbnb fee for a service code, from the already-resolved site fees. `null`
 * when there is none or it is a percentage (the final-price helper only converts a fixed fee).
 */
export function fixedFeeFor(fees: FeeRow[] | undefined, serviceCode: string): number | null {
  const f = fees?.find((x) => x.serviceCode === serviceCode)
  if (!f || f.chargeType !== 'fixed') return null
  const amount = f.feeAmount ?? 0
  return amount > 0 ? amount : null
}

export type FinalPriceResult =
  | { ok: true; price: string }
  | { ok: false; error: 'invalid' | 'tooLow' }

/** Guest's final price (as typed) -> the venue price to store: final - fee; refuses final <= fee. */
export function convertFinalPrice(finalInput: string, fee: number): FinalPriceResult {
  const n = Number(finalInput)
  if (finalInput.trim() === '' || !Number.isFinite(n) || n <= 0) return { ok: false, error: 'invalid' }
  const venue = venuePriceFromFinal(n, fee)
  if (venue == null) return { ok: false, error: 'tooLow' }
  return { ok: true, price: String(venue) }
}
