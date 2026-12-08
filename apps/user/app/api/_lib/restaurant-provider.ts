/**
 * Effective payment provider for a STANDALONE restaurant (no linked site).
 *
 * Venues read `Site.paymentProvider`, which `syncEffectiveProvider` derives with
 * `effectiveProviderFor` (selection once ready, else a ready fallback). A standalone restaurant has
 * no site row to hold that, so it is derived here from the same inputs, on read, from the partner
 * account's readiness. There is no previous effective provider to keep (`null`). Never read
 * `PartnerAccount.paymentProvider` (the raw SELECTION) for a charge; and never take a provider
 * from the client.
 */
import { effectiveProviderFor, toReadinessAccount, READINESS_SELECT } from '@repo/data/payment-providers/readiness'

/** Prisma select for `restaurant.partnerAccount` feeding `effectiveProviderForRestaurant`. */
export const RESTAURANT_PROVIDER_SELECT = READINESS_SELECT

/** Missing account -> 'mollie' (the legacy default, which then fails its own not-connected check). */
export function effectiveProviderForRestaurant(
  partnerAccount: Parameters<typeof toReadinessAccount>[0] | null | undefined,
): string {
  if (!partnerAccount) return 'mollie'
  return effectiveProviderFor(toReadinessAccount(partnerAccount), null)
}
