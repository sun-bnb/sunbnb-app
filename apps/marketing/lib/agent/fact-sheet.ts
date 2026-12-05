/**
 * The ONLY product facts the lead agent may state.
 *
 * The worst failure this feature can have is the agent telling a prospect something untrue —
 * a made-up price, customer count or revenue uplift. So the agent is grounded in this sheet and
 * told to say "I'm not sure, the team can confirm" for anything it doesn't cover. The eval
 * harness (`eval/scorers.ts`) derives its allow-list of figures from here, so a number the agent
 * quotes that is not on this sheet (or said by the prospect) fails the run.
 *
 * Pricing is read from `@repo/data/pricing-tiers` — the same source the billing seed and the
 * partner landing page use — so the agent can never quote a stale price.
 *
 * Feature facts live in `knowledge.ts` (one verified entry per topic, with its status);
 * this file assembles them with the plans and the questions that go to the team.
 */
import { PRICING_TIERS, PRICING_TIER_ORDER, PUBLISHED_TIER_ORDER } from '@repo/data/pricing-tiers'
import { KNOWLEDGE } from './knowledge.ts'
import { renderKnowledge } from './knowledge-schema.ts'

/** Questions the agent must NOT answer from its own knowledge — it routes them to the team. */
export const ASK_THE_TEAM = [
  'how many venues or customers use Sunbnb, and booking volumes',
  'expected revenue increase or any other results',
  'onboarding time and availability in a specific country',
  'custom integrations, discounts or negotiated pricing',
  'legal or tax advice',
] as const

export function renderFactSheet(): string {
  const plans = PUBLISHED_TIER_ORDER.map((tier) => {
    const p = PRICING_TIERS[tier]
    if (p.quoteOnly) return `- ${p.name}: no public price; for groups and larger venues. Price and terms are agreed with the team (quote on request).`
    const sites = p.maxSites === null ? 'unlimited venues' : p.maxSites === 1 ? '1 venue' : `up to ${p.maxSites} venues`
    const extras = [p.offPlatformBilling ? 'pay-on-site (availability-only) venues' : null, p.brandedBookingPage ? 'branded booking page' : null]
      .filter(Boolean)
      .join(', ')
    return `- ${p.name} (the plan): €${p.monthlyPrice} a month for the venue, ${sites}${extras ? `; includes ${extras}` : ''}. Guests pay a €${(p.perSaleFee ?? 0).toFixed(2)} Sunbnb service fee per sale made through Sunbnb, on top of the venue's price.`
  }).join('\n')

  return [
    'WHAT SUNBNB IS',
    'Sunbnb is software for beach clubs, sunbed concessions, hotels and beach restaurants to take sunbed reservations, food & drink orders and rentals online.',
    '',
    'PRODUCT KNOWLEDGE (verified; each topic says whether it is available today, coming, or not offered)',
    renderKnowledge(KNOWLEDGE),
    '',
    'PRICING',
    plans,
    'A sale is one payment: a sunbed booking (however many sunbeds), a food & drink order, a tab or a rental. The service fee is paid by the guest on top of the venue\'s price, online, by QR and on card at the venue; cash has no fee. The venue keeps its full price: the fee never comes out of its sales and Sunbnb never invoices it to the venue. A venue that wants an exact total for the guest simply sets its price that much lower. The fee is refunded to the guest when a booking is refunded in full.',
    'There is no free plan. A venue can be set up before subscribing, but takes no bookings or payments until it subscribes.',
    'The plan is billed monthly by card and can be cancelled at any time.',
    'Card processing is billed at the provider\'s cost as its own line, separate from the Sunbnb fee.',
    '',

    'ALWAYS REFER TO THE TEAM (never answer yourself)',
    ...ASK_THE_TEAM.map((q) => `- ${q}`),
  ].join('\n')
}

/** Every number the fact sheet states — the allow-list the eval scorer checks quoted figures against. */
export function factSheetFigures(): number[] {
  const figures = new Set<number>()
  for (const tier of PRICING_TIER_ORDER) {
    const p = PRICING_TIERS[tier]
    if (p.published && !p.quoteOnly) figures.add(p.monthlyPrice)
    if (p.perSaleFee !== null) figures.add(p.perSaleFee)
    if (p.maxSites !== null) figures.add(p.maxSites)
    if (p.maxHamacasPerSite !== null) figures.add(p.maxHamacasPerSite)
    if (p.monthlyCommissionCapPerSite !== null) figures.add(p.monthlyCommissionCapPerSite)
  }
  for (const e of KNOWLEDGE) for (const f of e.figures ?? []) figures.add(f)
  return [...figures]
}
