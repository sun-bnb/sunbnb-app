import { expect, request as playwrightRequest } from '@playwright/test'
import { prisma } from './prisma'
import { USER_APP } from './env'
import {
  READINESS_SELECT,
  effectiveProviderFor,
  isSelectableProvider,
  providerReadiness,
  toReadinessAccount,
} from '@repo/data/payment-providers/readiness'
import { outboxAvailable } from './remote'
import { CONFIRMATION_SUBJECT, RENTAL_CONFIRMATION_SUBJECT, emailsTo } from './outbox'

// The settled-state contract of a payable (track 036): status, payment ref, invoices,
// availability and the confirmation email must all agree. Every spec that creates a payable ends
// in `assertSettled`. It is a union on `kind` so order / rental / tab can be added without
// touching the callers.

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
    /** The rail's ref prefix (`vso_`, `viva_`, …), when the test did not see the ref itself. */
    refPrefix?: string
  } | null
  /**
   * Where the confirmation must have gone: exactly one email to this address. `null` = the
   * booking has no guest address (anonymous QR / POS booking, staff walk-in): `guestEmail` must be
   * NULL on the row, so no confirmation can have been sent.
   */
  guestEmail: string | null
  /**
   * `false` = do not count confirmation emails here. ONLY for a test whose twin asserts the email
   * count on its own (a known email-duplication gap must not hide the invoice assertions).
   */
  checkEmail?: boolean
  /** Seats the booking must hold, when the test knows them. */
  seatIds?: string[]
}

/** What the guest was charged online for a payable. */
export interface PaidOnline {
  /** The venue's amount (the PARTNER invoice total). */
  venueAmount: number
  /** The Sunbnb service fee snapshot (`guestServiceFee`); 0 = waived. */
  fee: number
  /** The ref the test saw, when it saw one. */
  paymentRef?: string
  /** What the provider actually charged, when the test can read it: must equal venue + fee. */
  providerAmount?: number
  /** The rail's ref prefix (`vso_`, …): the stored ref must start with it. */
  refPrefix?: string
}

/** The provider-side half of the contract: the amount charged and the rail of the stored ref. */
function expectProviderSide(paid: PaidOnline, storedRef: string | null, what: string): void {
  if (paid.providerAmount !== undefined) {
    expect(cents(paid.providerAmount), `${what}: provider amount = venue + fee (cents)`).toBe(
      cents(paid.venueAmount) + cents(paid.fee),
    )
  }
  if (paid.refPrefix) {
    expect(storedRef ?? '', `${what}: paymentRef names the rail`).toMatch(new RegExp(`^${paid.refPrefix}`))
  }
}

/** An F&B order placed from a reservation (`Order`, invoices by `orderId`). No email is sent. */
export interface SettledOrder {
  kind: 'order'
  id: string
  paid: PaidOnline
}

/**
 * An online rental GROUP: every `RentalBooking` sharing one `paymentRef` (there is no group
 * column). The fee snapshot sits on the LOWEST-id booking only; invoices link by `paymentRef`.
 */
export interface SettledRentalGroup {
  kind: 'rental-group'
  siteId: string
  /** The bookings the test expects in the group. */
  bookingIds: string[]
  paid: PaidOnline
  /** One "Equipment Rental Confirmed" email per GROUP goes here; null = no guest address. */
  guestEmail: string | null
}

/**
 * A dine-in tab (`TableTab`, invoices by `tableTabId`, both carrying `product = 'restaurant'`).
 * `paid` = closed online by the guest (status `paid`); `cash` = settled by staff
 * (`settled_cash`: PARTNER receipt only, no ref, no fee, no PLATFORM invoice). The tab path
 * sends no email, and has no till entry (`TillEntry` has no tab column).
 */
export interface SettledTab {
  kind: 'tab'
  id: string
  rounds: number
  paid?: PaidOnline
  cash?: { venueAmount: number }
}

/**
 * A table booking with a deposit (`TableReservation`): confirmed, deposit HELD. A deposit
 * carries NO guest fee and produces NO invoice (one is written only on a no-show charge).
 */
export interface SettledTableDeposit {
  kind: 'table-deposit'
  id: string
  depositAmount: number
  paymentRef?: string
  /** What the provider charged, when the test can read it: exactly the deposit (no fee on top). */
  providerAmount?: number
  /** "Reservation confirmed at <restaurant>" goes here, exactly once. */
  guestEmail: string
  restaurantName: string
}

/**
 * A staff CASH sale on the manage grid — a sunbed walk-in (`Reservation`) or a walk-in rental
 * (`RentalBooking`): `paid-in-cash`, no payment ref, no fee, exactly ONE un-voided till entry of
 * the venue amount, a PARTNER receipt and NO PLATFORM invoice. `refunded: true` = the walk-in
 * was unreserved afterwards: status `refunded`, the till entry voided, a credit note against the
 * receipt, the seat free again.
 */
export interface SettledCash {
  kind: 'cash-reservation' | 'cash-rental'
  id: string
  venueAmount: number
  refunded?: boolean
}

export type SettledPayable =
  | SettledReservation
  | SettledOrder
  | SettledRentalGroup
  | SettledTab
  | SettledTableDeposit
  | SettledCash

export async function assertSettled(payable: SettledPayable): Promise<void> {
  switch (payable.kind) {
    case 'reservation':
      return assertReservationSettled(payable)
    case 'order':
      return assertOrderSettled(payable)
    case 'rental-group':
      return assertRentalGroupSettled(payable)
    case 'tab':
      return assertTabSettled(payable)
    case 'table-deposit':
      return assertTableDepositSettled(payable)
    case 'cash-reservation':
      return assertCashReservationSettled(payable)
    case 'cash-rental':
      return assertCashRentalSettled(payable)
  }
}

// ─── Shared invoice contract ─────────────────────────────────────────────────

interface InvoiceRow {
  id: string
  issuerType: string
  recipientType: string | null
  totalAmount: number
  invoiceNumber: string | null
  creditsInvoiceId: string | null
  product?: string | null
  processingFee?: number | null
}

/**
 * What a STRIPE payment passes through to the venue: Stripe bills the platform for card
 * processing, so the product adds an estimate to `application_fee_amount` and bills the same
 * amount to the venue on a B2B PLATFORM invoice (a VAT-exempt `payment-processing` line,
 * `Invoice.processingFee`). The estimate is 1.5% + EUR 0.25 of what the guest paid
 * (packages/data/src/payment-providers/fee-policy.ts; deliberately restated here — an oracle that
 * imported the product's own constant would never notice it changing). 0 on every other rail.
 */
export function expectedProcessingPassThrough(ref: string | null | undefined, guestTotal: number): number {
  if (!ref?.startsWith('stripe_') || !(guestTotal > 0)) return 0
  return Math.round(guestTotal * 1.5 + 25) / 100
}

/** The B2B PLATFORM invoice(s) billed to the venue: none, or the one processing pass-through. */
function expectVenuePlatformInvoices(
  otherPlatform: InvoiceRow[],
  passThrough: number,
  what: string,
): void {
  if (passThrough > 0) {
    expect(otherPlatform.length, `${what}: exactly one PLATFORM invoice to the venue (Stripe processing pass-through)`).toBe(1)
    expect(cents(otherPlatform[0]?.processingFee), `${what}: Invoice.processingFee = the pass-through (cents)`).toBe(cents(passThrough))
    expect(cents(otherPlatform[0]?.totalAmount), `${what}: the venue is billed the pass-through only, no commission (cents)`).toBe(
      cents(passThrough),
    )
  } else {
    expect(otherPlatform.length, `${what}: no PLATFORM invoice billed to the venue`).toBe(0)
  }
}

/**
 * The invoices of ONE online payment: exactly one PARTNER invoice = the venue amount; exactly one
 * B2C PLATFORM invoice to the GUEST = the fee iff fee > 0; nothing else from the PLATFORM (no
 * commission billed to the venue on the demo / Mollie rails); no credit note; unique numbers.
 */
function expectOnlineInvoices(all: InvoiceRow[], paid: PaidOnline, what: string, ref?: string | null): void {
  const invoices = all.filter((i) => i.creditsInvoiceId === null)
  expect(all.length - invoices.length, `${what}: no credit note on a settled payable`).toBe(0)
  const partner = invoices.filter((i) => i.issuerType === 'PARTNER')
  const platform = invoices.filter((i) => i.issuerType === 'PLATFORM')
  const guestFee = platform.filter((i) => i.recipientType === 'GUEST')
  const otherPlatform = platform.filter((i) => i.recipientType !== 'GUEST')

  expect(partner.length, `${what}: exactly one PARTNER invoice`).toBe(1)
  expect(cents(partner[0]?.totalAmount), `${what}: PARTNER invoice total = venue amount (cents)`).toBe(
    cents(paid.venueAmount),
  )
  expect(guestFee.length, `${what}: GUEST PLATFORM invoice count`).toBe(paid.fee > 0 ? 1 : 0)
  if (paid.fee > 0) {
    expect(cents(guestFee[0]?.totalAmount), `${what}: GUEST PLATFORM invoice total = fee (cents)`).toBe(
      cents(paid.fee),
    )
  }
  expectVenuePlatformInvoices(
    otherPlatform,
    expectedProcessingPassThrough(ref ?? paid.paymentRef, (cents(paid.venueAmount) + cents(paid.fee)) / 100),
    what,
  )
  expectUniqueNumbers(invoices, what)
}

function expectUniqueNumbers(invoices: InvoiceRow[], what: string): void {
  const numbers = invoices.map((i) => i.invoiceNumber)
  expect(numbers.every((n) => !!n), `${what}: every invoice is numbered`).toBe(true)
  expect(new Set(numbers).size, `${what}: invoice numbers are unique`).toBe(numbers.length)
}

/** A cash sale's books: one PARTNER receipt of the venue amount, NO PLATFORM invoice. */
function expectCashInvoices(all: InvoiceRow[], venueAmount: number, refunded: boolean, what: string): void {
  expect(all.filter((i) => i.issuerType === 'PLATFORM').length, `${what}: NO PLATFORM invoice on a cash sale`).toBe(0)
  const receipts = all.filter((i) => i.creditsInvoiceId === null)
  const creditNotes = all.filter((i) => i.creditsInvoiceId !== null)
  expect(receipts.length, `${what}: exactly one PARTNER receipt`).toBe(1)
  expect(cents(receipts[0]?.totalAmount), `${what}: receipt total = venue amount (cents)`).toBe(cents(venueAmount))
  expect(creditNotes.length, `${what}: credit note count`).toBe(refunded ? 1 : 0)
  if (refunded) {
    expect(creditNotes[0]?.creditsInvoiceId, `${what}: the credit note rectifies the receipt`).toBe(receipts[0]?.id)
    expect(cents(creditNotes[0]?.totalAmount), `${what}: credit note total = −venue amount (cents)`).toBe(
      -cents(venueAmount),
    )
  }
  expectUniqueNumbers(all, what)
}

async function api() {
  return playwrightRequest.newContext({ baseURL: USER_APP, ignoreHTTPSErrors: true })
}

// ─── F&B order ───────────────────────────────────────────────────────────────

async function assertOrderSettled(p: SettledOrder): Promise<void> {
  const o = await prisma.order.findUnique({ where: { id: p.id }, include: { invoices: true, orderItems: true } })
  expect(o, `order ${p.id} exists`).not.toBeNull()
  if (!o) return
  expect(o.status, 'order status').toBe('complete')
  expect(o.orderItems.length, 'the order has items').toBeGreaterThan(0)
  expect(o.paymentRef, 'paymentRef is set on a paid order').toBeTruthy()
  if (p.paid.paymentRef) expect(o.paymentRef, 'paymentRef = the attempt that paid').toBe(p.paid.paymentRef)
  expect(cents(o.paymentAmount), 'paymentAmount = venue amount (cents)').toBe(cents(p.paid.venueAmount))
  expect(cents(o.totalPrice), 'totalPrice = venue amount (cents)').toBe(cents(p.paid.venueAmount))
  expect(o.guestServiceFee, 'guestServiceFee snapshot is written (NULL = legacy path)').not.toBeNull()
  expect(cents(o.guestServiceFee), 'guestServiceFee (cents)').toBe(cents(p.paid.fee))
  expectProviderSide(p.paid, o.paymentRef, 'order')
  expectOnlineInvoices(o.invoices, p.paid, 'order', o.paymentRef)
}

// ─── Rental group ────────────────────────────────────────────────────────────

export interface RentalAvailabilityEntry {
  rentalItemId: string
  totalQuantity: number
  inUse: number
  availableQuantity: number
}

/** `GET /api/sites/[id]/rental-availability` — what any guest sees. */
export async function publicRentalAvailability(siteId: string, from: Date, to: Date): Promise<RentalAvailabilityEntry[]> {
  const ctx = await api()
  try {
    const res = await ctx.get(`/api/sites/${siteId}/rental-availability`, {
      params: { from: from.toISOString(), to: to.toISOString() },
    })
    expect(res.ok(), `rental availability route responds (HTTP ${res.status()})`).toBe(true)
    return ((await res.json()) as { availability: RentalAvailabilityEntry[] }).availability
  } finally {
    await ctx.dispose()
  }
}

async function assertRentalGroupSettled(p: SettledRentalGroup): Promise<void> {
  const first = await prisma.rentalBooking.findUnique({ where: { id: p.bookingIds[0]! } })
  expect(first?.paymentRef, 'the rental carries a paymentRef').toBeTruthy()
  if (!first?.paymentRef) return
  if (p.paid.paymentRef) expect(first.paymentRef, 'paymentRef = the attempt that paid').toBe(p.paid.paymentRef)

  // The group = every booking sharing the ref.
  const group = await prisma.rentalBooking.findMany({
    where: { paymentRef: first.paymentRef },
    orderBy: { id: 'asc' },
    include: { rentalItem: true },
  })
  expect(group.map((b) => b.id).sort(), 'bookings in the payment group').toEqual([...p.bookingIds].sort())
  for (const b of group) {
    expect(b.status, `rental ${b.id} status`).toBe('complete')
    expect(b.siteId).toBe(p.siteId)
  }
  expect(
    group.reduce((sum, b) => sum + cents(b.paymentAmount), 0),
    'Σ paymentAmount = venue amount (cents)',
  ).toBe(cents(p.paid.venueAmount))

  // The fee is charged ONCE per payment: snapshot on the lowest-id booking, NULL on the rest.
  expect(group[0]!.guestServiceFee, 'fee snapshot on the lowest-id booking (NULL = legacy path)').not.toBeNull()
  expect(cents(group[0]!.guestServiceFee), 'guestServiceFee (cents)').toBe(cents(p.paid.fee))
  for (const b of group.slice(1)) {
    expect(b.guestServiceFee, `no second fee snapshot on rental ${b.id}`).toBeNull()
  }

  const invoices = await prisma.invoice.findMany({ where: { paymentRef: first.paymentRef } })
  expectProviderSide(p.paid, first.paymentRef, 'rental group')
  expectOnlineInvoices(invoices, p.paid, 'rental group', first.paymentRef)

  // Stock agrees with the status, through the PUBLIC route, for the booked window.
  const from = new Date(Math.min(...group.map((b) => b.from.getTime())))
  const to = new Date(Math.max(...group.map((b) => b.to.getTime())))
  const availability = await publicRentalAvailability(p.siteId, from, to)
  const booked = new Map<string, number>()
  for (const b of group) booked.set(b.rentalItemId, (booked.get(b.rentalItemId) ?? 0) + b.quantity)
  for (const [itemId, quantity] of booked) {
    const entry = availability.find((a) => a.rentalItemId === itemId)
    expect(entry, `rental item ${itemId} is in the public availability list`).toBeTruthy()
    expect(entry?.inUse, `rental item ${itemId}: units in use`).toBe(quantity)
    expect(entry?.availableQuantity, `rental item ${itemId}: stock is reduced`).toBe(entry!.totalQuantity - quantity)
  }

  if (p.guestEmail === null) {
    for (const b of group) expect(b.guestEmail, 'no guest address on the rental').toBeNull()
    return
  }
  await expectOneEmail(p.guestEmail, RENTAL_CONFIRMATION_SUBJECT)
}

// ─── Dine-in tab ─────────────────────────────────────────────────────────────

async function assertTabSettled(p: SettledTab): Promise<void> {
  const tab = await prisma.tableTab.findUnique({ where: { id: p.id }, include: { orders: true, invoices: true } })
  expect(tab, `tab ${p.id} exists`).not.toBeNull()
  if (!tab) return
  const venueAmount = p.paid?.venueAmount ?? p.cash!.venueAmount

  expect(tab.status, 'tab status').toBe(p.paid ? 'paid' : 'settled_cash')
  expect(tab.closedAt, 'the tab is closed').not.toBeNull()
  expect(tab.openTableId, 'the table is released (open_table_id NULLed)').toBeNull()
  expect(tab.orders.length, 'one order per round').toBe(p.rounds)
  expect(
    tab.orders.reduce((sum, o) => sum + cents(o.totalPrice), 0),
    'Σ round totals = venue amount (cents)',
  ).toBe(cents(venueAmount))
  for (const o of tab.orders) expect(o.status, `round ${o.id} is not left discarded/pending`).toBe('complete')
  for (const i of tab.invoices) expect(i.product, 'tab invoices carry the restaurant product').toBe('restaurant')

  if (p.paid) {
    expect(tab.paymentRef, 'paymentRef is set on a paid tab').toBeTruthy()
    if (p.paid.paymentRef) expect(tab.paymentRef, 'paymentRef = the attempt that paid').toBe(p.paid.paymentRef)
    expect(tab.guestServiceFee, 'guestServiceFee snapshot is written (NULL = legacy path)').not.toBeNull()
    expect(cents(tab.guestServiceFee), 'guestServiceFee (cents)').toBe(cents(p.paid.fee))
    expectProviderSide(p.paid, tab.paymentRef, 'tab')
    expectOnlineInvoices(tab.invoices, p.paid, 'tab', tab.paymentRef)
  } else {
    expect(tab.paymentRef, 'no paymentRef on a cash tab').toBeNull()
    expect(cents(tab.guestServiceFee), 'no guest fee on a cash tab').toBe(0)
    expectCashInvoices(tab.invoices, venueAmount, false, 'cash tab')
  }
}

// ─── Table deposit ───────────────────────────────────────────────────────────

/** `GET /api/restaurants/[id]/availability` — the slots any guest sees. */
export async function publicTableSlots(
  restaurantId: string,
  date: string,
  partySize: number,
): Promise<Array<{ from: string; to: string; availableTableIds: string[] }>> {
  const ctx = await api()
  try {
    const res = await ctx.get(`/api/restaurants/${restaurantId}/availability`, { params: { date, partySize } })
    expect(res.ok(), `table availability route responds (HTTP ${res.status()})`).toBe(true)
    return ((await res.json()) as { slots: Array<{ from: string; to: string; availableTableIds: string[] }> }).slots
  } finally {
    await ctx.dispose()
  }
}

async function assertTableDepositSettled(p: SettledTableDeposit): Promise<void> {
  const r = await prisma.tableReservation.findUnique({ where: { id: p.id }, include: { invoices: true } })
  expect(r, `table reservation ${p.id} exists`).not.toBeNull()
  if (!r) return
  expect(r.status, 'table reservation status').toBe('confirmed')
  expect(r.depositStatus, 'deposit status').toBe('held')
  expect(cents(r.depositAmount), 'depositAmount (cents)').toBe(cents(p.depositAmount))
  expect(r.paymentRef, 'paymentRef is set on a held deposit').toBeTruthy()
  if (p.paymentRef) expect(r.paymentRef).toBe(p.paymentRef)
  if (p.providerAmount !== undefined) {
    expect(cents(p.providerAmount), 'provider amount = the deposit, no fee on top (cents)').toBe(cents(p.depositAmount))
  }
  expect(r.tableId, 'a table is assigned').toBeTruthy()

  // A deposit is held, not sold: no invoice, and never a guest fee.
  expect(r.invoices.length, 'no invoice for a held deposit').toBe(0)
  const byRef = await prisma.invoice.findMany({ where: { paymentRef: r.paymentRef! } })
  expect(byRef.length, 'no invoice (and no GUEST fee invoice) under the deposit ref').toBe(0)

  // The slot agrees with the status, through the PUBLIC route: the table is taken at that time.
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(r.from)
  const slots = await publicTableSlots(r.restaurantId, date, r.partySize)
  const slot = slots.find((s) => new Date(s.from).getTime() === r.from.getTime())
  if (slot) expect(slot.availableTableIds, 'the booked table is no longer offered in its slot').not.toContain(r.tableId)
  // (no slot entry at all = nothing left to offer at that time, which is also consistent)

  await expectOneEmail(p.guestEmail, new RegExp(`^Reservation confirmed at ${escapeRegExp(p.restaurantName)}`))
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ─── Cash (manage grid) ──────────────────────────────────────────────────────

function expectTill(
  entries: Array<{ amount: number; voidedAt: Date | null }>,
  venueAmount: number,
  refunded: boolean,
  what: string,
): void {
  const live = entries.filter((e) => e.voidedAt === null)
  if (refunded) {
    // Voided in place — or, when a till close already swept it, netted by a counter-entry.
    expect(
      live.reduce((sum, e) => sum + cents(e.amount), 0),
      `${what}: the till no longer holds the refunded cash`,
    ).toBe(0)
    expect(entries.length, `${what}: the till entry is kept (voided), not deleted`).toBeGreaterThan(0)
  } else {
    expect(live.length, `${what}: exactly ONE un-voided till entry`).toBe(1)
    expect(cents(live[0]?.amount), `${what}: till entry amount = venue amount (cents)`).toBe(cents(venueAmount))
  }
}

/** The receipt is written right AFTER the sale row (a second transaction) — wait for it. */
async function receiptWritten(where: { reservationId: string } | { paymentRef: string }): Promise<void> {
  await expect
    .poll(() => prisma.invoice.count({ where }), { message: 'the cash receipt is written', timeout: 15_000 })
    .toBeGreaterThan(0)
}

async function assertCashReservationSettled(p: SettledCash): Promise<void> {
  await receiptWritten({ reservationId: p.id })
  const r = await prisma.reservation.findUnique({
    where: { id: p.id },
    include: { items: { select: { id: true } }, invoices: true, tillEntries: true },
  })
  expect(r, `reservation ${p.id} exists`).not.toBeNull()
  if (!r) return
  expect(r.status, 'cash walk-in status').toBe(p.refunded ? 'refunded' : 'paid-in-cash')
  expect(r.paymentRef, 'no paymentRef on a cash sale').toBeNull()
  expect(cents(r.guestServiceFee), 'NO guest fee on a cash sale').toBe(0)
  expect(cents(r.paymentAmount), 'paymentAmount = venue amount (cents)').toBe(cents(p.venueAmount))
  expectTill(r.tillEntries, p.venueAmount, !!p.refunded, 'cash walk-in')
  expectCashInvoices(r.invoices, p.venueAmount, !!p.refunded, 'cash walk-in')

  const availability = await publicAvailability(r.siteId, r.from, r.to)
  for (const { id } of r.items) {
    const entry = availability.find((a) => a.itemId === id)
    expect(entry, `seat ${id} is in the public availability list`).toBeTruthy()
    expect(entry?.available, `seat ${id} availability`).toBe(!!p.refunded)
  }
}

async function assertCashRentalSettled(p: SettledCash): Promise<void> {
  await receiptWritten({ paymentRef: `cash-rental-${p.id}` })
  const b = await prisma.rentalBooking.findUnique({ where: { id: p.id }, include: { tillEntries: true } })
  expect(b, `rental booking ${p.id} exists`).not.toBeNull()
  if (!b) return
  expect(b.status, 'cash rental status').toBe('paid-in-cash')
  expect(b.paymentRef, 'no paymentRef on a cash rental').toBeNull()
  expect(cents(b.guestServiceFee), 'NO guest fee on a cash rental').toBe(0)
  expect(cents(b.paymentAmount), 'paymentAmount = venue amount (cents)').toBe(cents(p.venueAmount))
  expectTill(b.tillEntries, p.venueAmount, false, 'cash rental')
  // A rental receipt links by ref only (`Invoice` has no rental column): `cash-rental-<bookingId>`.
  const invoices = await prisma.invoice.findMany({ where: { paymentRef: `cash-rental-${b.id}` } })
  expectCashInvoices(invoices, p.venueAmount, false, 'cash rental')

  const availability = await publicRentalAvailability(b.siteId, b.from, b.to)
  const entry = availability.find((a) => a.rentalItemId === b.rentalItemId)
  expect(entry?.inUse, 'the rented unit counts as in use').toBe(b.quantity)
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
    if (p.paid.refPrefix) expect(r.paymentRef, 'paymentRef names the rail').toMatch(new RegExp(`^${p.paid.refPrefix}`))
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
    // No commission billed to the venue; on Stripe one processing-only pass-through invoice.
    expectVenuePlatformInvoices(
      otherPlatform,
      expectedProcessingPassThrough(r.paymentRef, (cents(p.paid.venueAmount) + cents(p.paid.fee)) / 100),
      'reservation',
    )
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
  if (p.checkEmail === false) return
  if (p.guestEmail === null) {
    expect(r.guestEmail, 'no guest address on the booking (nothing to email)').toBeNull()
    return
  }
  if (!outboxAvailable('exactly one confirmation email')) {
    expect(r.guestEmail, 'the booking carries the guest address the email goes to').toBe(p.guestEmail)
    return
  }
  await expectOneEmail(p.guestEmail, CONFIRMATION_SUBJECT)
}

/** Exactly ONE email matching `subject` reaches `to` (and no duplicate shortly after). */
export async function expectOneEmail(to: string, subject: RegExp): Promise<void> {
  if (!outboxAvailable(`exactly one email ${subject} to the guest`)) return
  await expect
    .poll(() => emailsTo(to, subject).length, {
      message: `an email ${subject} to ${to} reaches the outbox`,
      timeout: 15_000,
    })
    .toBeGreaterThan(0)
  // A duplicate would come from a second confirm path (poll / webhook) shortly after the first.
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(emailsTo(to, subject).length, `exactly ONE email ${subject} to ${to}`).toBe(1)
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


// ─── Provider onboarding (track 036 O3/O4) ──────────────────────────────────────────────────────

/**
 * The settled-state contract of a partner's provider onboarding; every onboarding spec ends in it
 * (after the UI work, against the database):
 *   - exactly ONE provider is selected, or none (null = legacy default, shown as mollie);
 *   - every venue's effective `Site.paymentProvider` is a FIXED POINT of the readiness rule
 *     (`effectiveProviderFor`): the selected provider once it is ready, else the previous one while
 *     that still works, else the selection — never a provider that is neither;
 *   - no half-written provider columns, per rail (a connected rail has everything its later steps
 *     read; a disconnected rail has nothing left behind).
 */
export async function assertOnboardingSettled(partnerUserId: string): Promise<void> {
  const row = await prisma.partnerAccount.findUniqueOrThrow({ where: { userId: partnerUserId } })
  const problems: string[] = []

  if (row.paymentProvider !== null && !isSelectableProvider(row.paymentProvider)) {
    problems.push(`selected provider "${row.paymentProvider}" is not one of mollie|viva|stripe`)
  }

  // Mollie: access token, refresh token, expiry, profile and onboarding status travel together.
  const mollie = {
    accessToken: !!row.mollieAccessToken,
    refreshToken: !!row.mollieRefreshToken,
    expiresAt: !!row.mollieTokenExpiresAt,
    profileId: !!row.mollieProfileId,
    onboardingStatus: !!row.mollieOnboardingStatus,
  }
  if (mollie.accessToken) {
    for (const [k, present] of Object.entries(mollie)) if (!present) problems.push(`mollie: access token without ${k}`)
  } else {
    for (const [k, present] of Object.entries(mollie)) if (present) problems.push(`mollie: ${k} left behind without an access token`)
  }

  // Viva: account id <-> connectedAt + status; verified <-> merchant id; nothing without an account.
  if (row.vivaAccountId) {
    if (!row.vivaConnectedAt) problems.push('viva: account id without connectedAt')
    if (!row.vivaVerificationStatus) problems.push('viva: account id without a verification status')
    if (row.vivaVerificationStatus === 'verified' && !row.vivaMerchantId) problems.push('viva: verified without a merchant id')
  } else {
    for (const [k, v] of Object.entries({
      merchantId: row.vivaMerchantId,
      status: row.vivaVerificationStatus,
      sourceCode: row.vivaSourceCode,
      connectedAt: row.vivaConnectedAt,
    })) {
      if (v) problems.push(`viva: ${k} left behind without an account id`)
    }
  }

  // Stripe: account id <-> connectedAt; nothing without an account; charges enabled needs details.
  if (row.stripeConnectAccountId) {
    if (!row.stripeConnectConnectedAt) problems.push('stripe: account id without connectedAt')
    if (row.stripeConnectChargesEnabled && !row.stripeConnectDetailsSubmitted) {
      problems.push('stripe: charges enabled but details not submitted')
    }
  } else {
    const left = {
      chargesEnabled: row.stripeConnectChargesEnabled,
      payoutsEnabled: row.stripeConnectPayoutsEnabled,
      detailsSubmitted: row.stripeConnectDetailsSubmitted,
      onboardingStatus: row.stripeConnectOnboardingStatus,
      requirementsDue: row.stripeConnectRequirementsDue.length > 0,
      tosAcceptedAt: row.stripeConnectTosAcceptedAt,
      connectedAt: row.stripeConnectConnectedAt,
    }
    for (const [k, v] of Object.entries(left)) if (v) problems.push(`stripe: ${k} left behind without an account id`)
  }

  const account = toReadinessAccount(
    await prisma.partnerAccount.findUniqueOrThrow({ where: { userId: partnerUserId }, select: READINESS_SELECT }),
  )
  const sites = await prisma.site.findMany({ where: { userId: partnerUserId }, select: { id: true, paymentProvider: true } })
  for (const site of sites) {
    const expected = effectiveProviderFor(account, site.paymentProvider)
    if (site.paymentProvider !== expected) {
      problems.push(
        `site ${site.id}: effective provider "${site.paymentProvider}" but the readiness rule gives "${expected}" ` +
          `(selected ${account.paymentProvider ?? 'null'}, ready: ${(['mollie', 'viva', 'stripe'] as const)
            .filter((p) => providerReadiness(account, p).ready)
            .join(',') || 'none'})`,
      )
    }
  }

  expect(problems, `onboarding state of ${partnerUserId} is inconsistent`).toEqual([])
}

/**
 * The books after a FULL refund of an ONLINE payment (the "refund -> credit notes" rule; not the
 * cash walk-in rule, which `assertSettled` handles with its own single receipt credit):
 *   - every PARTNER sale invoice has exactly ONE PARTNER credit note, linked by `creditsInvoiceId`,
 *     totalling its negated amount (the pair cancels out), in the partner's own `-R-` series;
 *   - the GUEST PLATFORM fee invoice (when there is a fee) has exactly one GUEST credit note, -fee;
 *   - a credit note credits exactly one sale and no sale is credited twice; numbers are unique;
 *   - nothing else is credited (no credit note against another PLATFORM invoice).
 * `where` selects the payable's invoices (`{ paymentRef }`, `{ reservationId }`, `{ orderId }`, ...).
 * Pass `fee` (the guest fee snapshot) to also pin the GUEST credit note; omit it to only require
 * the pairing for whatever GUEST invoice exists.
 */
export async function assertRefundCreditNotes(
  where: Record<string, unknown>,
  opts: { venueAmount?: number; fee?: number } = {},
): Promise<void> {
  const all = await prisma.invoice.findMany({ where, orderBy: { createdAt: 'asc' } })
  const sales = all.filter((i) => i.creditsInvoiceId === null)
  const notes = all.filter((i) => i.creditsInvoiceId !== null)
  const partnerSales = sales.filter((i) => i.issuerType === 'PARTNER')
  const guestSales = sales.filter((i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST')

  expect(partnerSales.length, 'refund books: at least one PARTNER sale invoice to credit').toBeGreaterThan(0)
  if (opts.venueAmount !== undefined) {
    expect(
      partnerSales.reduce((sum, i) => sum + cents(i.totalAmount), 0),
      'refund books: PARTNER sales = the venue amount (cents)',
    ).toBe(cents(opts.venueAmount))
  }
  const pairs: [typeof sales, 'PARTNER' | 'GUEST'][] = [[partnerSales, 'PARTNER'], [guestSales, 'GUEST']]
  for (const [group, who] of pairs) {
    for (const sale of group) {
      const credits = notes.filter((n) => n.creditsInvoiceId === sale.id)
      expect(credits.length, `refund books: exactly one ${who} credit note against ${who} invoice ${sale.invoiceNumber}`).toBe(1)
      const note = credits[0]!
      expect(note.issuerType, `${who} credit note is issued by the same party as the sale`).toBe(sale.issuerType)
      expect(note.recipientType ?? null, `${who} credit note keeps the sale's recipient`).toBe(sale.recipientType ?? null)
      expect(cents(note.totalAmount), `${who} credit note = the negated sale total (cents)`).toBe(-cents(sale.totalAmount))
      expect(cents(note.totalAmount) + cents(sale.totalAmount), `${who} sale + credit note cancel out`).toBe(0)
      if (who === 'PARTNER') {
        expect(note.invoiceNumber ?? '', 'PARTNER credit note is in the partner\'s own -R- series').toMatch(/-R-\d{4}-\d+$/)
      }
    }
  }
  if (opts.fee !== undefined) {
    expect(guestSales.length, 'refund books: GUEST fee invoice iff fee > 0').toBe(opts.fee > 0 ? 1 : 0)
    if (opts.fee > 0) expect(cents(guestSales[0]!.totalAmount)).toBe(cents(opts.fee))
  }
  const credited = new Set([...partnerSales, ...guestSales].map((i) => i.id))
  for (const n of notes) expect(credited.has(n.creditsInvoiceId!), `credit note ${n.invoiceNumber} credits a PARTNER or GUEST sale`).toBe(true)
  expect(notes.length, 'no credit note beyond one per credited sale').toBe(
    partnerSales.length + guestSales.length,
  )
  expectUniqueNumbers(all, 'refund books')
}

/**
 * A sunbed card collect that did not go through (failed / declined / cancelled / closed before a
 * method / interrupted) leaves the seat EXACTLY as it was before the payment (founder 2026-12-17):
 * `restored: 'free'` (default) = the walk-in row is gone and the seat is publicly bookable;
 * `restored: 'held'` = the hold is back (status `held`, seat still taken). Either way: no invoice,
 * no till entry, no attempt still in flight for the reservation, and no payment ref on a surviving row.
 */
export async function assertCollectRolledBack(p: {
  siteId: string
  reservationId: string
  seatIds: string[]
  from: Date
  to: Date
  restored?: 'free' | 'held'
}): Promise<void> {
  const restored = p.restored ?? 'free'
  const row = await prisma.reservation.findUnique({ where: { id: p.reservationId } })
  if (restored === 'free') {
    expect(row, 'rolled back: the walk-in row is deleted').toBeNull()
  } else {
    expect(row?.status, 'rolled back: the hold is restored').toBe('held')
    expect(row?.paymentRef ?? null, 'rolled back: no payment ref on the restored hold').toBeNull()
    expect(row?.guestServiceFee ?? null, 'rolled back: no fee snapshot on the restored hold').toBeNull()
  }
  expect(await prisma.invoice.count({ where: { reservationId: p.reservationId } }), 'rolled back: no invoice').toBe(0)
  expect(await prisma.tillEntry.count({ where: { reservationId: p.reservationId } }), 'rolled back: no till entry').toBe(0)
  const inFlight = await prisma.paymentAttempt.count({
    where: { entityId: p.reservationId, status: { in: ['creating', 'open'] } },
  })
  expect(inFlight, 'rolled back: no payment attempt left in flight').toBe(0)
  const availability = await publicAvailability(p.siteId, p.from, p.to)
  for (const id of p.seatIds) {
    expect(
      availability.find((a) => a.itemId === id)?.available,
      `rolled back: seat ${id} is ${restored === 'free' ? 'bookable again' : 'still held'}`,
    ).toBe(restored === 'free')
  }
}
