import { stripeClient } from './stripe-api'
import { prisma } from '../prisma'
import { PARTNERS } from '../seed'

// Connected accounts the onboarding specs create (track 036 O3): list them by the
// `metadata.partnerAccountId` the partner app stamps, and ALWAYS delete them afterwards. The
// persistent Stripe e2e partner's account is never touched; `stripeClient()` refuses non-test keys.

async function persistentAccountId(): Promise<string | null> {
  const row = await prisma.partnerAccount.findUnique({
    where: { userId: PARTNERS.stripe.userId },
    select: { stripeConnectAccountId: true },
  })
  return row?.stripeConnectAccountId ?? null
}

/** Connected accounts on the platform whose metadata names this partner (v1 list sees v2 accounts too). */
export async function stripeAccountsOf(partnerUserId: string): Promise<string[]> {
  const stripe = stripeClient()
  const found: string[] = []
  // Newest first; a test account is always among the most recent ones.
  const page = await stripe.accounts.list({ limit: 100 })
  for (const a of page.data) if (a.metadata?.partnerAccountId === partnerUserId) found.push(a.id)
  return found
}

/**
 * Delete every Stripe account of this partner: the ids passed in (read from the DB while the test
 * ran) plus whatever the metadata search finds. Errors of one delete never stop the others, but
 * the list of failures is returned so the caller can fail loudly.
 */
export async function deleteStripeAccountsOf(partnerUserId: string, known: string[] = []): Promise<string[]> {
  const protectedId = await persistentAccountId()
  const ids = new Set(known)
  try {
    for (const id of await stripeAccountsOf(partnerUserId)) ids.add(id)
  } catch {
    /* a key without list permission: the known ids still get deleted */
  }
  const failed: string[] = []
  const stripe = stripeClient()
  for (const id of ids) {
    if (id === protectedId) continue
    try {
      await stripe.accounts.del(id)
    } catch (err) {
      if ((err as { code?: string }).code !== 'resource_missing') failed.push(`${id}: ${(err as Error).message.split('\n')[0]}`)
    }
  }
  return failed
}
