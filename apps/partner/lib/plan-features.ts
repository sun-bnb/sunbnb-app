import prisma from '@repo/data/PrismaCient'
import { getEffectiveSubscriptionForUser, setupFeatures } from '@repo/data/subscription'
import { checkChargeAllowed, type ChargeKind } from '@repo/data/plan-gate'

/**
 * Server-side plan gates for site settings and staff payments. The UI hides gated
 * options but the action is the boundary. Returns an error string, or null when allowed.
 * A partner who has not subscribed (STARTER) can set sites up but cannot take payments
 * or make a site visible.
 */
export type GatedFeature = 'ONLINE_PAYMENTS' | 'FOOD_AND_BEVERAGE' | 'OFF_PLATFORM_BILLING'

/** The partner-facing refusal when the account has no plan (not subscribed). */
export const SUBSCRIBE_TO_TAKE_PAYMENTS = 'Subscribe to start taking payments. Go to Account → Subscription.'

const COPY: Record<GatedFeature, string> = {
  ONLINE_PAYMENTS:
    'Online card payments are not included in your plan. Contact us to change your plan.',
  FOOD_AND_BEVERAGE:
    'Food and drink ordering is not included in your plan. Contact us to change your plan.',
  OFF_PLATFORM_BILLING:
    'Pay-on-site venues are not included in your plan. Contact us to change your plan.',
}

/**
 * SETUP gate (site type, products, rentals): a partner who has not subscribed sets up as on
 * the plan (`setupFeatures`); only an agreement that switches a feature off refuses here.
 */
export async function planGateError(
  userId: string,
  needs: readonly GatedFeature[],
): Promise<string | null> {
  const features = setupFeatures(await getEffectiveSubscriptionForUser(userId))
  for (const feature of needs) {
    if (!features[feature]) return COPY[feature]
  }
  return null
}

/**
 * Site-scoped variant: gates on the SITE OWNER's plan, not the caller's — a sudo admin
 * editing a partner's site must see the partner's entitlements, not their own.
 */
export async function sitePlanGateError(
  siteId: string,
  needs: readonly GatedFeature[],
): Promise<string | null> {
  const site = await prisma.site.findUnique({ where: { id: siteId }, select: { userId: true } })
  // A missing site has nothing to gate; the action's own ownership / update path refuses it.
  if (!site?.userId) return null
  return planGateError(site.userId, needs)
}

/**
 * Staff / go-live gate on the owner of `scope` (a site, or a restaurant for tabs): may it
 * take a payment of `kind` through Sunbnb? Same rule the guest charge routes apply.
 */
export async function paymentsGateError(
  kind: ChargeKind,
  scope: { siteId?: string | null; restaurantId?: string | null },
): Promise<string | null> {
  const gate = await checkChargeAllowed(kind, scope)
  return gate.allowed ? null : SUBSCRIBE_TO_TAKE_PAYMENTS
}
