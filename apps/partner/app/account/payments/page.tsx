import { redirect } from 'next/navigation'
import { auth } from '@/app/auth'
import prisma from '@repo/data/PrismaCient'
import { availabilityFor, isParkedProvider, offeredProviders } from '@repo/data/payment-providers/availability'
import {
  READINESS_SELECT,
  providerReadiness,
  selectedProvider,
  toReadinessAccount,
  isSelectableProvider,
} from '@repo/data/payment-providers/readiness'
import PaymentsView, { type ProviderCardData } from './view'

export default async function PaymentsPage() {
  const session = await auth()
  if (!session?.user) redirect('/api/auth/signin')

  const row = await prisma.partnerAccount.findUnique({
    where: { userId: session.user.id },
    select: READINESS_SELECT,
  })
  if (!row) redirect('/account')

  const firstSite = await prisma.site.findFirst({
    where: { userId: session.user.id },
    orderBy: { createdAt: 'asc' },
    select: { paymentProvider: true },
  })

  // toReadinessAccount turns the Mollie token into a boolean — the token never reaches the client.
  const account = toReadinessAccount(row)
  const providers: ProviderCardData[] = offeredProviders().map((p) => ({
    provider: p,
    readiness: providerReadiness(account, p),
    availability: availabilityFor(p, account.country),
  }))
  const effectiveRaw = isSelectableProvider(firstSite?.paymentProvider) ? firstSite.paymentProvider : null
  // A parked provider (Viva) is never shown. If an account somehow still stores one as its
  // selection / effective provider, render the offered cards with none selected so the partner
  // simply picks Mollie or Stripe (selecting overwrites the stored value).
  const selectedRaw = selectedProvider(account)
  const selected = isParkedProvider(selectedRaw) ? null : selectedRaw
  const effective = effectiveRaw && !isParkedProvider(effectiveRaw) ? effectiveRaw : null

  return (
    <PaymentsView
      providers={providers}
      selected={selected}
      effective={effective}
      country={account.country}
    />
  )
}
