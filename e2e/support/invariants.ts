import { expect, request as playwrightRequest } from '@playwright/test'
import { prisma } from './prisma'
import { USER_APP } from './env'
import { CONFIRMATION_SUBJECT, emailsTo } from './outbox'

// The settled-state contract of a payable (track 036): status, payment ref, invoices,
// availability and the confirmation email must all agree. Every spec that creates a payable ends
// in `assertSettled`. It is a union on `kind` so order / rental / tab can be added without
// touching the callers; only `reservation` exists today.

const cents = (n: number | null | undefined) => Math.round((n ?? 0) * 100)

export interface SettledReservation {
  kind: 'reservation'
  id: string
  /**
   * What the guest was charged online. Omit (or `null`) for a booking on a pay-at-the-venue site:
   * then there must be no payment ref, no amount and no invoice at all.
   */
  paid?: {
    /** The venue's amount (`Reservation.paymentAmount`, the PARTNER invoice total). */
    venueAmount: number
    /** The Sunbnb service fee snapshot (`guestServiceFee`); 0 = waived. */
    fee: number
    /** The ref the test saw (return URL / provider). Omit when the test never sees one. */
    paymentRef?: string
    /** What the provider actually charged, when the test can read it: must equal venue + fee. */
    providerAmount?: number
  } | null
  /** Where the confirmation must have gone: exactly one email to this address. */
  guestEmail: string
  /** Seats the booking must hold, when the test knows them. */
  seatIds?: string[]
}

export type SettledPayable = SettledReservation

export async function assertSettled(payable: SettledPayable): Promise<void> {
  switch (payable.kind) {
    case 'reservation':
      return assertReservationSettled(payable)
  }
}

async function assertReservationSettled(p: SettledReservation): Promise<void> {
  const r = await prisma.reservation.findUnique({
    where: { id: p.id },
    include: { items: { select: { id: true } }, invoices: true },
  })
  expect(r, `reservation ${p.id} exists`).not.toBeNull()
  if (!r) return

  // ── One terminal status ────────────────────────────────────────────────────
  expect(r.status, 'reservation status').toBe('complete')

  const seatIds = r.items.map((i) => i.id).sort()
  expect(seatIds.length, 'reservation holds at least one seat').toBeGreaterThan(0)
  if (p.seatIds) expect(seatIds, 'reserved seats').toEqual([...p.seatIds].sort())

  // ── Payment ref + amounts ──────────────────────────────────────────────────
  const invoices = r.invoices.filter((i) => i.creditsInvoiceId === null)
  expect(r.invoices.length - invoices.length, 'no credit note on a settled booking').toBe(0)
  const partner = invoices.filter((i) => i.issuerType === 'PARTNER')
  const platform = invoices.filter((i) => i.issuerType === 'PLATFORM')
  const guestFee = platform.filter((i) => i.recipientType === 'GUEST')
  const otherPlatform = platform.filter((i) => i.recipientType !== 'GUEST')

  if (p.paid) {
    expect(r.paymentRef, 'paymentRef is set on a paid booking').toBeTruthy()
    if (p.paid.paymentRef) expect(r.paymentRef, 'paymentRef = the attempt that paid').toBe(p.paid.paymentRef)
    expect(cents(r.paymentAmount), 'paymentAmount = venue amount (cents)').toBe(cents(p.paid.venueAmount))
    expect(r.guestServiceFee, 'guestServiceFee snapshot is written (NULL = legacy path)').not.toBeNull()
    expect(cents(r.guestServiceFee), 'guestServiceFee (cents)').toBe(cents(p.paid.fee))
    if (p.paid.providerAmount !== undefined) {
      expect(cents(p.paid.providerAmount), 'provider amount = venue + fee (cents)').toBe(
        cents(p.paid.venueAmount) + cents(p.paid.fee),
      )
    }

    // Exactly ONE PARTNER invoice = the venue amount.
    expect(partner.length, 'exactly one PARTNER invoice').toBe(1)
    expect(cents(partner[0]?.totalAmount), 'PARTNER invoice total = venue amount (cents)').toBe(
      cents(p.paid.venueAmount),
    )
    // Exactly ONE B2C PLATFORM invoice to the guest iff the fee is > 0, = the fee.
    expect(guestFee.length, 'GUEST PLATFORM invoice count').toBe(p.paid.fee > 0 ? 1 : 0)
    if (p.paid.fee > 0) {
      expect(cents(guestFee[0]?.totalAmount), 'GUEST PLATFORM invoice total = fee (cents)').toBe(cents(p.paid.fee))
    }
    // No commission billed to the venue (demo / Mollie rails; Stripe adds a processing-only
    // invoice — extend here when the stripe project lands).
    expect(otherPlatform.length, 'no other PLATFORM invoice').toBe(0)
  } else {
    expect(r.paymentRef, 'no paymentRef on a pay-at-the-venue booking').toBeNull()
    expect(cents(r.paymentAmount), 'no amount on a pay-at-the-venue booking').toBe(0)
    expect(invoices.length, 'no invoice on a pay-at-the-venue booking').toBe(0)
  }

  // ── No duplicate invoice / number ──────────────────────────────────────────
  const numbers = invoices.map((i) => i.invoiceNumber)
  expect(numbers.every((n) => !!n), 'every invoice is numbered').toBe(true)
  expect(new Set(numbers).size, 'invoice numbers are unique').toBe(numbers.length)

  // ── Availability agrees with the status (through the PUBLIC route) ─────────
  const availability = await publicAvailability(r.siteId, r.from, r.to)
  for (const seatId of seatIds) {
    const entry = availability.find((a) => a.itemId === seatId)
    expect(entry, `seat ${seatId} is in the public availability list`).toBeTruthy()
    expect(entry?.available, `seat ${seatId} reads as unavailable`).toBe(false)
  }

  // ── Exactly one confirmation email ─────────────────────────────────────────
  await expect
    .poll(() => emailsTo(p.guestEmail, CONFIRMATION_SUBJECT).length, {
      message: `a confirmation email to ${p.guestEmail} reaches the outbox`,
      timeout: 15_000,
    })
    .toBeGreaterThan(0)
  // A duplicate would come from a second confirm path (poll / webhook) shortly after the first.
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(emailsTo(p.guestEmail, CONFIRMATION_SUBJECT).length, 'exactly ONE confirmation email').toBe(1)
}

export interface AvailabilityEntry {
  itemId: string
  available: boolean
}

/** `GET /api/sites/[id]/availability` — what any guest sees. */
export async function publicAvailability(siteId: string, from: Date, to: Date): Promise<AvailabilityEntry[]> {
  const api = await playwrightRequest.newContext({ baseURL: USER_APP, ignoreHTTPSErrors: true })
  try {
    const res = await api.get(`/api/sites/${siteId}/availability`, {
      params: { from: from.toISOString(), to: to.toISOString() },
    })
    expect(res.ok(), `availability route responds (HTTP ${res.status()})`).toBe(true)
    const body = (await res.json()) as { availability: AvailabilityEntry[] }
    return body.availability
  } finally {
    await api.dispose()
  }
}

/**
 * Nothing half-done is left on the site: no reservation waiting for a payment that was never
 * started (pending / processing with no ref). Turned on globally in P4.
 */
export async function assertNoOrphans(siteId: string): Promise<void> {
  const orphans = await prisma.reservation.findMany({
    where: { siteId, status: { in: ['pending', 'processing'] }, paymentRef: null },
    select: { id: true, status: true },
  })
  expect(orphans, `no pending/processing reservation without a paymentRef on site ${siteId}`).toEqual([])
}
