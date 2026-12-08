'use server'

import { revalidatePath } from 'next/cache'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import type { SelectableProvider } from '@repo/data/payment-refs'
import { availabilityFor, isParkedProvider } from '@repo/data/payment-providers/availability'
import { isSelectableProvider } from '@repo/data/payment-providers/readiness'
import { syncEffectiveProvider } from '@repo/data/payment-providers/selection'

/**
 * Select which payment provider guests use for this partner's venues. Stores the
 * SELECTED provider; the EFFECTIVE one (Site.paymentProvider) only flips once the
 * selection is ready — `syncEffectiveProvider` decides.
 */
export async function selectPaymentProvider(
  provider: string
): Promise<
  | { status: 'ok'; selected: SelectableProvider; effective: SelectableProvider }
  | { status: 'error'; errors: string[] }
> {
  const session = await auth()
  if (!session?.user) return { status: 'error', errors: ['Not authenticated'] }

  if (!isSelectableProvider(provider)) return { status: 'error', errors: ['Invalid payment provider'] }

  // Parked providers (Viva, founder 2026-12-08) can't be chosen, whatever the country says.
  if (isParkedProvider(provider)) return { status: 'error', errors: ['This payment provider is not available'] }

  const userId = session.user.id
  const account = await prisma.partnerAccount.findUnique({
    where: { userId },
    select: { country: true },
  })
  if (!account) return { status: 'error', errors: ['No partner account found'] }

  if (!availabilityFor(provider, account.country).online) {
    return { status: 'error', errors: ['Not available in your country'] }
  }

  await prisma.partnerAccount.update({
    where: { userId },
    data: { paymentProvider: provider },
  })
  let synced
  try {
    synced = await syncEffectiveProvider(userId)
  } catch (err) {
    // The selection is stored; the next status poll / hub load re-syncs the sites. We need
    // the result's `effective`, so surface an error instead of a thrown action.
    console.error('[PaymentProvider] effective-provider sync failed after selection:', err)
    revalidatePath('/account/payments')
    return { status: 'error', errors: ['Your choice was saved but venues could not be updated yet. Please refresh.'] }
  }
  const { selected, effective } = synced

  revalidatePath('/account/payments')
  revalidatePath('/sites')
  return { status: 'ok', selected, effective }
}
