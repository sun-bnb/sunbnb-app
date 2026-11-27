/**
 * The prospect's numbers (track 027 P10) — honest by construction:
 *  - the ONLY figures we supply are the plan catalogue (`@repo/data/pricing-tiers`, the one
 *    billing uses) and arithmetic;
 *  - everything else is the prospect's own input: their sunbed price (set in the guest booking),
 *    and — only if they choose to give it — how many sunbeds they'd sell online on a typical day;
 *  - no default occupancy, no uplift, no "extra revenue" claims;
 *  - every output carries a `trace`: the formula with their numbers, shown on "How is this
 *    calculated?".
 *
 * The plan (2026-11-27): a monthly price plus a fixed fee per sale. A sale is one payment, so a
 * guest booking several sunbeds at once pays the fee once; we don't know how the prospect's
 * sunbeds group into bookings, so the figures assume one sunbed per booking — the most it can
 * cost them. Custom (quote-only) has no public price and is never projected.
 */
import { PRICING_TIERS, PRICING_TIER_ORDER } from '@repo/data/pricing-tiers'

export type Tier = (typeof PRICING_TIER_ORDER)[number]

/** Plans with a public price — the only ones a projection can show. */
export const PROJECTED_TIERS = PRICING_TIER_ORDER.filter(
  (t) => PRICING_TIERS[t].published && !PRICING_TIERS[t].quoteOnly && PRICING_TIERS[t].perSaleFee !== null,
)

export interface ProjectionInput {
  /** Their price per sunbed per day, in euros (1–500). */
  price: number
  /** Their sunbed count (from the mockup). */
  sunbeds: number
  /** Optional: sunbeds sold online on a typical day. Absent → no monthly figures at all. */
  onlinePerDay?: number | null
}

export interface TierLine {
  tier: Tier
  name: string
  monthlyPrice: number
  /** The fixed fee per sale (one payment), in euros. */
  perSaleFee: number
  /** What the venue keeps of one online sunbed-day sold on its own (the most the fee can take). */
  keepPerBed: number
  /** Only with onlinePerDay: Sunbnb's cost for a 30-day month (plan fee + per-sale fees, at most). */
  monthlyCost: number | null
  trace: string[]
}

export interface Projection {
  input: Required<Omit<ProjectionInput, 'onlinePerDay'>> & { onlinePerDay: number | null }
  tiers: TierLine[]
  /** Only with onlinePerDay: online revenue in a 30-day month. */
  monthlyOnline: number | null
  trace: string[]
}

export const MONTH_DAYS = 30
const r2 = (n: number) => Math.round(n * 100) / 100
const eur = (n: number) => `€${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`

/** Validated input, or null — public data (it is also posted to the server). */
export function parseProjectionInput(raw: unknown): ProjectionInput | null {
  if (!raw || typeof raw !== 'object') return null
  const { price, sunbeds, onlinePerDay } = raw as Record<string, unknown>
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 1 || price > 500) return null
  if (!Number.isInteger(sunbeds) || (sunbeds as number) < 1 || (sunbeds as number) > 5000) return null
  let online: number | null = null
  if (onlinePerDay !== undefined && onlinePerDay !== null) {
    if (!Number.isInteger(onlinePerDay) || (onlinePerDay as number) < 0 || (onlinePerDay as number) > (sunbeds as number)) return null
    online = onlinePerDay as number
  }
  return { price, sunbeds: sunbeds as number, onlinePerDay: online }
}

export function project(input: ProjectionInput): Projection {
  const price = r2(input.price)
  const online = input.onlinePerDay ?? null
  const monthlyOnline = online === null ? null : r2(online * price * MONTH_DAYS)

  const tiers: TierLine[] = PROJECTED_TIERS.map((tier) => {
    const t = PRICING_TIERS[tier]
    const fee = t.perSaleFee ?? 0
    const keepPerBed = r2(Math.max(0, price - fee))
    const trace = [
      `${t.name}: ${eur(fee)} per sale. One sunbed at ${eur(price)} booked on its own: you keep ${eur(keepPerBed)}; a guest booking several sunbeds at once pays the fee once.`,
    ]
    let monthlyCost: number | null = null
    if (online !== null) {
      const sales = online * MONTH_DAYS
      monthlyCost = r2(t.monthlyPrice + fee * sales)
      trace.push(
        `${t.name} for a ${MONTH_DAYS}-day month: ${eur(t.monthlyPrice)} + ${eur(fee)} × ${sales} sales = ${eur(monthlyCost)} at most (one sunbed per booking; less when guests book several together).`,
      )
    }
    return { tier, name: t.name, monthlyPrice: t.monthlyPrice, perSaleFee: fee, keepPerBed, monthlyCost, trace }
  })

  const trace = monthlyOnline === null ? [] : [`Online in a ${MONTH_DAYS}-day month: ${online} sunbeds × ${eur(price)} × ${MONTH_DAYS} = ${eur(monthlyOnline)} (your estimate).`]
  return { input: { price, sunbeds: input.sunbeds, onlinePerDay: online }, tiers, monthlyOnline, trace }
}
