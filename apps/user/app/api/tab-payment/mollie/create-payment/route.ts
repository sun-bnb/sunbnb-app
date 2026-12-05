/**
 * POST /api/tab-payment/mollie/create-payment
 *
 * Creates a Mollie payment for a dine-in tab using Mollie for Platforms.
 *
 * The payment is created on the PARTNER's Mollie account (via their OAuth
 * access token), making the partner the Merchant of Record. Our platform
 * commission is collected as an applicationFee that Mollie routes to us.
 *
 * Security model: NO ownership check by design. This follows the
 * QR-URL-as-credential model — possessing the open tab's CUID (from the QR
 * URL) is the credential, exactly as getTabState. Any holder of the QR-URL
 * (i.e. anyone at the table) may initiate payment for the tab.
 *
 * Concurrency: the tab is atomically claimed (TAB_OPEN → TAB_PENDING_PAYMENT)
 * before the total is computed. This blocks concurrent second payers and
 * freezes ordering so the total cannot drift after the claim. Any failure
 * after the claim reverts it to TAB_OPEN so the tab never wedges in
 * pending_payment.
 *
 * Flow:
 * 1. Validate tabId + redirectUrl
 * 2. Atomically claim the tab (TAB_OPEN → TAB_PENDING_PAYMENT)
 * 3. Compute payableTotal via calculateTabTotal (never trust client totals)
 * 4. Load partner's Mollie credentials + resolve profile
 * 5. Create payment on partner's account with applicationFee
 * 6. Store paymentRef on tab, return checkoutUrl
 */

import prisma from '@repo/data/PrismaCient'
import { checkChargeAllowed } from '@repo/data/plan-gate'
import { loadTabFeeContext, calculateTabTotal } from '@repo/data/payment'
import { guestChargeForTab, markTabCheckoutStarted } from '@repo/data/guest-charge'
import { isTestMode } from '@repo/data/env'
import { createMolliePaymentWithFeeFallback } from '@repo/data/mollie-app-fee'
import { claimTabForPayment, releaseTabClaim } from '@repo/data/checkout'
import { attachRef, claimAttempt, releaseAttempt } from '@repo/data/payment-attempt'
import { NextRequest } from 'next/server'
import { getMollieClientForPartner, getValidMollieToken } from '@/app/api/_lib/mollie'
import { isValidEntityId } from '@/app/api/_lib/payment-ids'
import { answerBusyClaim } from '@/app/api/_lib/attempt-claim'

export async function POST(request: NextRequest) {
  const body = await request.json()
  const { tabId, redirectUrl } = body

  // ── Validate inputs ──────────────────────────────────────────────────────

  if (!tabId) {
    return Response.json({ error: 'tabId is required' }, { status: 400 })
  }

  if (!isValidEntityId(tabId)) {
    return Response.json({ error: 'Invalid tabId format' }, { status: 400 })
  }

  if (!redirectUrl) {
    return Response.json({ error: 'redirectUrl is required' }, { status: 400 })
  }

  // Validate redirectUrl — must be on our own domain to prevent open redirect
  const allowedOrigin = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || ''
  try {
    const parsed = new URL(redirectUrl)
    const expected = new URL(allowedOrigin)
    if (parsed.origin !== expected.origin) {
      return Response.json({ error: 'Invalid redirectUrl' }, { status: 400 })
    }
  } catch {
    return Response.json({ error: 'Invalid redirectUrl' }, { status: 400 })
  }

  // ── Claim the tab atomically (TAB_OPEN → TAB_PENDING_PAYMENT) ───────────
  // This blocks concurrent second payers and freezes ordering so the total
  // computed next cannot drift. `claimTabForPayment` also reopens a DEAD claim (a payer that
  // crashed before the ref was recorded) instead of wedging the tab (track 036 G5).
  const claimResult = await claimTabForPayment(tabId)
  if (claimResult === 'not_found') return Response.json({ error: 'Tab not found' }, { status: 404 })
  if (claimResult === 'in_progress') return Response.json({ error: 'Payment already in progress' }, { status: 409 })
  if (claimResult === 'closed') return Response.json({ error: 'Tab is already closed' }, { status: 409 })
  if (claimResult === 'invalid') return Response.json({ error: 'Tab cannot be paid in its current state' }, { status: 409 })

  // Revert the claim on any failure after this point (also closes the tab's active attempt)
  const revertClaim = () => releaseTabClaim(tabId)

  // ── Compute payableTotal (NEVER from client) ─────────────────────────────
  const totals = await calculateTabTotal(tabId)

  if (totals.payableTotal <= 0) {
    await revertClaim()
    return Response.json({ error: 'Invalid payment amount' }, { status: 400 })
  }

  // Load the tab to get siteId/restaurantId for fee context
  const tab = await prisma.tableTab.findUnique({
    where: { id: tabId },
    select: { id: true, siteId: true, restaurantId: true },
  })

  if (!tab) {
    await revertClaim()
    return Response.json({ error: 'Tab not found' }, { status: 404 })
  }

  // Plan gate (CR-002 machinery): a plan or agreement without online payments is refused.
  const gate = await checkChargeAllowed('tab', { siteId: tab.siteId, restaurantId: tab.restaurantId })
  if (!gate.allowed) {
    await revertClaim()
    return Response.json({ error: gate.message }, { status: 403 })
  }

  // ── Load partner's Mollie credentials ────────────────────────────────────
  // Restaurant-anchored (dine-in v2): linked venues (siteId set) resolve fees
  // through the site rail; standalone restaurants resolve through the
  // account tier directly. loadTabFeeContext branches on tab.siteId.
  let partnerAccount: Awaited<ReturnType<typeof loadTabFeeContext>>['partnerAccount']

  try {
    const ctx = await loadTabFeeContext(
      { siteId: tab.siteId, restaurantId: tab.restaurantId },
      'food-and-beverage',
    )
    partnerAccount = ctx.partnerAccount
  } catch (err) {
    await revertClaim()
    console.error('[TabPayment] Failed to load fee context:', err)
    return Response.json({ error: 'Failed to load payment configuration' }, { status: 500 })
  }

  if (!partnerAccount?.mollieAccessToken) {
    await revertClaim()
    return Response.json(
      { error: 'Partner has not connected their Mollie account' },
      { status: 400 },
    )
  }

  // ── Ensure the access token is valid (auto-refresh if expired) ───────────
  let validAccessToken: string
  try {
    validAccessToken = await getValidMollieToken(partnerAccount.userId)
  } catch (err) {
    await revertClaim()
    console.error('[TabPayment] Token refresh failed:', err)
    return Response.json(
      {
        error:
          'Partner Mollie session has expired. Please ask the merchant to reconnect their Mollie account.',
      },
      { status: 401 },
    )
  }

  // ── Guest charge (track 035): venue total + Sunbnb service fee ───────────
  // Resolved server-side by guestChargeForTab; the fee is the applicationFee.
  let charge: Awaited<ReturnType<typeof guestChargeForTab>>
  try {
    charge = await guestChargeForTab(tabId)
  } catch (err) {
    await revertClaim()
    console.error('[TabPayment] Failed to resolve guest charge:', err)
    return Response.json({ error: 'Failed to load payment configuration' }, { status: 500 })
  }
  const applicationFeeAmount = charge.fee

  const amountValue = charge.guestTotal.toFixed(2)
  const feeValue = applicationFeeAmount.toFixed(2)

  // Build webhook URL
  const baseUrl =
    process.env.NEXT_PUBLIC_BASE_URL ||
    `${request.headers.get('x-forwarded-proto') || 'https'}://${request.headers.get('x-forwarded-host') || request.headers.get('host') || 'localhost:3002'}`
  const webhookUrl = new URL('/api/webhooks/mollie', baseUrl).toString()

  const mollie = getMollieClientForPartner(validAccessToken)

  // ── Resolve profile ID dynamically ───────────────────────────────────────
  let profileId = partnerAccount.mollieProfileId
  if (!profileId) {
    try {
      const profiles = await mollie.profiles.page()
      const active = profiles.find(
        (p: any) => p.status === 'verified' || p.status === 'unverified',
      )
      if (!active) {
        await revertClaim()
        return Response.json(
          {
            error:
              'Merchant has no active website profile. Please create one in the Mollie Dashboard.',
          },
          { status: 400 },
        )
      }
      profileId = active.id
    } catch (err) {
      await revertClaim()
      console.error('[TabPayment] Failed to fetch profiles:', err)
      return Response.json({ error: 'Failed to retrieve merchant website profiles' }, { status: 500 })
    }
  }

  // ── Create payment on the partner's Mollie account ───────────────────────
  // Own-account fallback: platform-operated venues (partner OAuth = our own
  // Mollie org) get a one-shot retry without the applicationFee.
  // ATOMIC ATTEMPT CLAIM before the provider is called (track 036 M1).
  const attemptClaim = await claimAttempt({
    provider: 'mollie',
    kind: 'tab',
    entityId: tabId,
    siteId: tab.siteId,
    restaurantId: tab.restaurantId,
    partnerAccountId: partnerAccount.userId,
    amount: charge.guestTotal,
    guestServiceFee: charge.fee,
  })
  if (attemptClaim.status === 'busy') return answerBusyClaim(attemptClaim.attempt) // the winner owns the tab claim
  const attemptId = attemptClaim.attempt.id

  let payment
  try {
    const result = await createMolliePaymentWithFeeFallback(
      (p) => mollie.payments.create(p),
      {
        profileId: profileId!,
        amount: {
          value: amountValue,
          currency: 'EUR',
        },
        description: `Tab ${tabId}`,
        redirectUrl,
        webhookUrl,
        metadata: JSON.stringify({
          type: 'tab',
          entityId: tabId,
          restaurantId: tab.restaurantId,
          ...(tab.siteId ? { siteId: tab.siteId } : {}),
        }),
        ...(applicationFeeAmount > 0 && {
          applicationFee: {
            amount: {
              value: feeValue,
              currency: 'EUR',
            },
            description: 'Platform fee',
          },
        }),
        ...(isTestMode() && { testmode: true }),
      },
      '[TabPayment]',
    )
    payment = result.payment
  } catch (error: any) {
    await releaseAttempt(attemptId)
    await revertClaim()
    console.error('[TabPayment] Mollie error:', {
      title: error?.title,
      detail: error?.detail,
      field: error?.field,
      statusCode: error?.statusCode,
      message: error?.message,
    })

    if (error?.statusCode === 422) {
      return Response.json(
        {
          error: 'Payment could not be processed. Please try again or contact support.',
        },
        { status: 422 },
      )
    }

    return Response.json({ error: 'Failed to create payment' }, { status: 500 })
  }

  const checkoutUrl = payment.getCheckoutUrl()

  // Ref on the ATTEMPT first, then on the tab (stays TAB_PENDING_PAYMENT): a crash between the
  // two still leaves the Mollie payment findable by ref.
  await attachRef(attemptId, payment.id, { checkoutUrl: checkoutUrl ?? null })
  await markTabCheckoutStarted(tabId, payment.id, charge.fee)
  if (!checkoutUrl) {
    // Revert is not critical here — the paymentRef is already set. But we should
    // inform the caller so they can poll.
    console.error('[TabPayment] No checkout URL returned for payment:', payment.id)
    return Response.json({ error: 'Failed to get checkout URL' }, { status: 500 })
  }

  return Response.json({
    checkoutUrl,
    paymentId: payment.id,
  })
}
