import prisma from '@repo/data/PrismaCient'
import type { SelectableProvider } from '@repo/data/payment-refs'
import { availabilityFor, offeredProviders } from '@repo/data/payment-providers/availability'
import {
  READINESS_SELECT,
  providerReadiness,
  selectedProvider,
  toReadinessAccount,
} from '@repo/data/payment-providers/readiness'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'

/**
 * Best-effort `syncEffectiveProvider`: connection state just changed, so the sites'
 * EFFECTIVE provider may need to follow. Never throws — a sync failure must not fail
 * the request that already persisted the connection change (the next status poll
 * or the payments hub re-syncs).
 */
export async function syncEffectiveProviderSafe(userId: string | null | undefined): Promise<void> {
  if (!userId) return
  try {
    await syncEffectiveProvider(userId)
  } catch (err) {
    console.error('[PaymentProvider] effective-provider sync failed:', err)
  }
}

/**
 * A provider was just DISCONNECTED (voluntary): if it was the partner's SELECTED one and another
 * offered provider is ready, move the selection there so the hub does not show a permanent
 * "switch pending" for a provider the partner just removed. With no other ready provider the
 * selection is left alone (venues keep pointing at it; the readiness gate + "finish setup" banner
 * apply). Involuntary losses (Stripe restriction, revoked Mollie token) never call this: only the
 * effective provider falls back (`syncEffectiveProvider`). Best-effort, never throws; call it
 * BEFORE `syncEffectiveProviderSafe` so the sync sees the new selection.
 */
export async function reselectAfterDisconnect(userId: string, disconnected: SelectableProvider): Promise<void> {
  try {
    const row = await prisma.partnerAccount.findUnique({ where: { userId }, select: READINESS_SELECT })
    if (!row) return
    const account = toReadinessAccount(row)
    if (selectedProvider(account) !== disconnected) return
    const next = offeredProviders().find(
      (p) => p !== disconnected && availabilityFor(p, account.country).online && providerReadiness(account, p).ready,
    )
    if (!next) return
    await prisma.partnerAccount.update({ where: { userId }, data: { paymentProvider: next } })
  } catch (err) {
    console.error('[PaymentProvider] re-selection after disconnect failed:', err)
  }
}
