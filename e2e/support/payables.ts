import type { APIResponse, BrowserContext, Page } from '@playwright/test'
import { expect } from '@playwright/test'
import { withAnonId } from './auth'
import { bookAnonymousPaid, euro, payNowHosted, reservationOfSite } from './booking'
import { placeRound } from './dine'
import { USER_APP } from './env'
import { guestEmail } from './ids'
import { hydrated } from './pos'
import { prisma } from './prisma'
import { railDriver, type CreateBody, type HostedCheckout, type Rail } from './providers/rail'
import { rentItemsAndPayNow } from './rental'
import {
  PARTNERS,
  seedProducts,
  seedRentalItems,
  seedReservation,
  seedRestaurant,
  seedSeats,
  seedSite,
  type RestaurantHandle,
  type SeatHandle,
  type SiteHandle,
} from './seed'

// The five online payables, each driven through the real UI as far as the provider's hosted
// checkout, on a given RAIL (track 036 P3 — the failure tests are written once and take the rail).
//
//   <kind>ToPayStep   the payable exists and waits for the guest to press the pay button
//                     (no provider payment yet: `paymentRef` is NULL),
//   <kind>ToCheckout  …the guest pressed it and the browser is on the hosted page.
//
// Every restaurant is LINKED to a site: the rail and the fee resolve through the site, and the
// site id is the scope of `runReconcile(siteId)`.

// ─── POST /api/payment/create, called directly ───────────────────────────────

export type { CreateBody }

export interface CreateResult {
  http: number
  checkoutUrl?: string
  paymentRef?: string
  error?: string
}

async function parseCreate(res: APIResponse): Promise<CreateResult> {
  // The neutral route answers `paymentRef`, the Mollie routes `paymentId` — the same thing.
  const body = (await res.json().catch(() => ({}))) as {
    checkoutUrl?: string
    paymentRef?: string
    paymentId?: string
    error?: string
  }
  return {
    http: res.status(),
    checkoutUrl: body.checkoutUrl,
    paymentRef: body.paymentRef ?? body.paymentId,
    error: body.error,
  }
}

/**
 * The rail's checkout create (`RailDriver.createRequest`: the neutral `POST /api/payment/create`
 * on Stripe / Viva, the dedicated routes on Mollie) on the guest's own request context, `times`
 * requests fired AT ONCE — a double click, two tabs, a retry. `redirectUrl` only has to be on the
 * app's origin.
 */
export async function createCheckouts(
  context: BrowserContext,
  rail: Rail,
  body: CreateBody,
  times = 1,
): Promise<CreateResult[]> {
  const { path, data } = railDriver(rail).createRequest(body, `${USER_APP}/payment/complete`)
  const send = async () => parseCreate(await context.request.post(`${USER_APP}${path}`, { data, timeout: 60_000 }))
  return Promise.all(Array.from({ length: times }, send))
}

// ─── Sunbed reservation ──────────────────────────────────────────────────────

export const RESERVATION_PRICE = 10
export const RESERVATION_FEE = 0.49

export interface ReservationAtPayStep {
  rail: Rail
  site: SiteHandle
  seats: SeatHandle[]
  email: string
  anonId: string
  reservationId: string
  venueAmount: number
  fee: number
  createBody: CreateBody
}

/** Anonymous guest books one seat on a paid site and stands on the pay step (nothing created at the provider). */
export async function reservationToPayStep(
  page: Page,
  context: BrowserContext,
  rail: Rail,
  label: string,
): Promise<ReservationAtPayStep> {
  const site = await seedSite({ provider: railDriver(rail).partner, paid: true, price: RESERVATION_PRICE, fee: RESERVATION_FEE })
  const seats = await seedSeats(site, 1)
  const email = guestEmail(label)
  const anonId = await withAnonId(context)
  const { venueAmount } = await bookAnonymousPaid(page, site, 1, email)
  await expect(page.getByRole('button', { name: 'Pay now' }).filter({ visible: true })).toBeVisible({ timeout: 30_000 })
  const reservation = await reservationOfSite(site.id)
  expect(reservation.anonId).toBe(anonId)
  return {
    rail,
    site,
    seats,
    email,
    anonId,
    reservationId: reservation.id,
    venueAmount,
    fee: site.fee,
    createBody: { kind: 'reservation', reservationId: reservation.id, anonId },
  }
}

export async function reservationToCheckout(page: Page, context: BrowserContext, rail: Rail, label: string) {
  const at = await reservationToPayStep(page, context, rail, label)
  await payNowHosted(page, at.site, at.venueAmount, at.fee)
  const checkout = await railDriver(rail).onCheckout(page)
  const row = await prisma.reservation.findUniqueOrThrow({ where: { id: at.reservationId } })
  expect(row.status, 'the booking waits for the provider').toBe('processing')
  expect(row.paymentRef, 'the stored ref is the provider payment the guest is looking at').toBe(checkout.paymentRef)
  return { ...at, checkout, from: row.from, to: row.to }
}

// ─── F&B order (from a reservation) ──────────────────────────────────────────

export const ORDER_FEE = 0.35
export const ORDER_VENUE_TOTAL = 11 * 2 + 2.5 // 24.50

export async function orderToPayStep(page: Page, context: BrowserContext, rail: Rail) {
  const site = await seedSite({
    provider: railDriver(rail).partner,
    paid: false,
    appSales: true,
    orderPaymentType: 'paid',
    fees: { 'food-and-beverage': ORDER_FEE },
  })
  const seats = await seedSeats(site, 1)
  const [burger, water] = await seedProducts(site, [
    { name: 'E2E Burger', gross: 11 },
    { name: 'E2E Water', gross: 2.5, category: 'drink' },
  ])
  const anonId = await withAnonId(context)
  const reservation = await seedReservation(site, seats, { anonId })
  const guestTotal = ORDER_VENUE_TOTAL + ORDER_FEE

  await page.goto(`/reservations/${reservation.id}?anonId=${anonId}`)
  const openMenu = page.getByRole('button', { name: 'Food & Drinks' })
  await expect(openMenu).toBeVisible({ timeout: 45_000 })
  await hydrated(openMenu)
  await openMenu.click()

  const card = (name: string) => page.locator('div.rounded-2xl').filter({ has: page.getByText(name, { exact: true }) })
  await expect(card(burger!.name)).toBeVisible()
  await card(burger!.name).getByRole('button', { name: 'Add one' }).click()
  await card(burger!.name).getByRole('button', { name: 'Add one' }).click()
  await card(water!.name).getByRole('button', { name: 'Add one' }).click()
  await page.getByRole('button', { name: /Checkout/ }).click()
  await expect(page.getByRole('heading', { name: 'Review your order' })).toBeVisible()
  await page.getByRole('button', { name: /Continue to payment/ }).click()
  await expect(page.getByRole('heading', { name: 'Order payment' })).toBeVisible({ timeout: 30_000 })
  const payButton = page.getByRole('button', { name: `Pay ${euro(guestTotal)}` })
  await expect(payButton).toBeEnabled({ timeout: 30_000 })

  const orders = await prisma.order.findMany({ where: { siteId: site.id } })
  expect(orders.length, 'exactly one order was created').toBe(1)
  const order = orders[0]!
  return {
    rail,
    site,
    seats,
    anonId,
    reservation,
    orderId: order.id,
    venueAmount: ORDER_VENUE_TOTAL,
    fee: ORDER_FEE,
    payButton,
    createBody: { kind: 'order', orderId: order.id, anonId } as CreateBody,
  }
}

export async function orderToCheckout(page: Page, context: BrowserContext, rail: Rail) {
  const at = await orderToPayStep(page, context, rail)
  await at.payButton.click()
  const checkout = await railDriver(rail).onCheckout(page)
  const row = await prisma.order.findUniqueOrThrow({ where: { id: at.orderId } })
  expect(row.status, 'the order waits for the provider').toBe('processing')
  expect(row.paymentRef).toBe(checkout.paymentRef)
  return { ...at, checkout }
}

// ─── Rental group ────────────────────────────────────────────────────────────

export const RENTAL_FEE = 0.6
export const RENTAL_VENUE_TOTAL = 15 + 12

async function seedRentalSite(rail: Rail, label: string) {
  const site = await seedSite({
    provider: railDriver(rail).partner,
    paid: true,
    price: 10,
    features: ['rentals'],
    fees: { 'equipment-rental': RENTAL_FEE },
    label,
  })
  const [kayak, board] = await seedRentalItems(site, [
    { name: 'E2E Kayak', pricePerDay: 15, totalQuantity: 3 },
    { name: 'E2E Paddleboard', pricePerDay: 12, totalQuantity: 2 },
  ])
  return { site, kayak: kayak!, board: board! }
}

/** Two rental items in one payment; the browser is on the hosted page. */
export async function rentalToCheckout(page: Page, context: BrowserContext, rail: Rail, label: string) {
  const { site, kayak, board } = await seedRentalSite(rail, 'Rental')
  const anonId = await withAnonId(context)
  const email = guestEmail(label)
  await rentItemsAndPayNow(page, site.id, [kayak.name, board.name], email, {
    venueTotal: RENTAL_VENUE_TOTAL,
    fee: RENTAL_FEE,
  })
  const checkout = await railDriver(rail).onCheckout(page)
  const bookings = await prisma.rentalBooking.findMany({ where: { siteId: site.id }, orderBy: { id: 'asc' } })
  expect(bookings.length, 'one booking per cart line').toBe(2)
  for (const b of bookings) {
    expect(b.status, 'the bookings wait for the provider').toBe('processing')
    expect(b.paymentRef, 'one payment for the group').toBe(checkout.paymentRef)
  }
  return {
    rail,
    site,
    kayak,
    board,
    anonId,
    email,
    checkout,
    bookings,
    bookingIds: bookings.map((b) => b.id),
    venueAmount: RENTAL_VENUE_TOTAL,
    fee: RENTAL_FEE,
  }
}

/**
 * A rental group written straight into the DB as the booking action leaves it BEFORE the payment
 * is created: two `pending` bookings of one anonymous guest for today, DB prices, no ref.
 * (The UI creates the bookings and the payment in one click, so "pending without a payment" can
 * only be reached this way.)
 */
export async function seedPendingRentalGroup(rail: Rail, anonId: string, email: string) {
  const { site, kayak, board } = await seedRentalSite(rail, 'Rental')
  const { e2eId } = await import('./ids')
  const from = new Date()
  from.setHours(0, 0, 0, 0)
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000 - 1)
  const bookingIds: string[] = []
  for (const item of [kayak, board]) {
    const id = e2eId()
    await prisma.rentalBooking.create({
      data: {
        id,
        siteId: site.id,
        rentalItemId: item.id,
        userId: site.partner.userId,
        from,
        to,
        quantity: 1,
        durationType: 'days',
        totalPrice: item.pricePerDay!,
        paymentAmount: item.pricePerDay!,
        status: 'pending',
        anonId,
        guestEmail: email,
      },
    })
    bookingIds.push(id)
  }
  bookingIds.sort()
  return {
    rail,
    site,
    kayak,
    board,
    anonId,
    email,
    bookingIds,
    from,
    to,
    venueAmount: RENTAL_VENUE_TOTAL,
    fee: RENTAL_FEE,
    createBody: { kind: 'rental', rentalBookingIds: bookingIds, anonId } as CreateBody,
  }
}

// ─── Dine-in tab ─────────────────────────────────────────────────────────────

export const TAB_FEE = 0.35
export const TAB_VENUE_TOTAL = 16

/** One round on a table's tab; the tab is `open`, nothing created at the provider. */
export async function tabToPayStep(page: Page, context: BrowserContext, rail: Rail) {
  const partner = railDriver(rail).partner
  const site = await seedSite({ provider: partner, paid: false, fees: { 'food-and-beverage': TAB_FEE } })
  const restaurant = await seedRestaurant({
    partner: PARTNERS[partner],
    site,
    dineIn: true,
    tables: [{ capacity: 4 }],
    menu: [{ name: 'E2E Paella', gross: TAB_VENUE_TOTAL }],
  })
  const table = restaurant.tables[0]!
  await withAnonId(context)
  await page.goto(`/tables/${table.id}`)
  await placeRound(page, 'E2E Paella')
  const tab = await prisma.tableTab.findFirstOrThrow({ where: { tableId: table.id } })
  expect(tab.status).toBe('open')
  return {
    rail,
    site,
    restaurant,
    table,
    tabId: tab.id,
    rounds: 1,
    venueAmount: TAB_VENUE_TOTAL,
    fee: TAB_FEE,
    createBody: { kind: 'tab', tabId: tab.id } as CreateBody,
  }
}

export async function tabToCheckout(page: Page, context: BrowserContext, rail: Rail) {
  const at = await tabToPayStep(page, context, rail)
  await page.getByRole('button', { name: /close & pay/i }).click()
  const confirm = page.getByRole('dialog', { name: 'Confirm payment' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Pay now', exact: true }).click()
  const checkout = await railDriver(rail).onCheckout(page)
  const row = await prisma.tableTab.findUniqueOrThrow({ where: { id: at.tabId } })
  expect(row.status, 'the tab is claimed while the guest pays').toBe('pending_payment')
  expect(row.paymentRef).toBe(checkout.paymentRef)
  return { ...at, checkout }
}

// ─── Table deposit ───────────────────────────────────────────────────────────

export const DEPOSIT_PER_GUEST = 5
export const DEPOSIT_PARTY = 2
export const DEPOSIT_AMOUNT = DEPOSIT_PER_GUEST * DEPOSIT_PARTY

/** A table booking with a deposit; the browser is on the hosted page. */
export async function depositToCheckout(page: Page, context: BrowserContext, rail: Rail, label: string) {
  const partner = railDriver(rail).partner
  const site = await seedSite({ provider: partner, paid: false, label: 'Table' })
  const restaurant: RestaurantHandle = await seedRestaurant({
    partner: PARTNERS[partner],
    site,
    noShowPolicy: 'deposit',
    tables: [{ capacity: 4, requiresDeposit: true, depositPerGuest: DEPOSIT_PER_GUEST }],
    alwaysOpen: true,
  })
  const anonId = await withAnonId(context)
  const email = guestEmail(label)
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
    new Date(Date.now() + 24 * 60 * 60 * 1000),
  )

  await page.goto(`/sites/${site.id}/table?date=${date}&partySize=${DEPOSIT_PARTY}`)
  await expect(page.getByRole('heading', { name: `Book a table at ${restaurant.name}` })).toBeVisible({
    timeout: 45_000,
  })
  const slot = page.getByRole('button', { name: /^12:00/ })
  await expect(slot).toBeVisible({ timeout: 30_000 })
  await hydrated(slot)
  await slot.click()
  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible()
  await page.getByRole('textbox', { name: /^Name/ }).fill('E2E Guest')
  await page.getByRole('textbox', { name: /^Email/ }).fill(email)
  await page.getByRole('button', { name: 'Confirm reservation', exact: true }).click()
  await expect(page.getByText('A refundable deposit is required to confirm your table.')).toBeVisible({
    timeout: 30_000,
  })
  const pending = await prisma.tableReservation.findFirstOrThrow({ where: { restaurantId: restaurant.id } })
  expect(pending.status).toBe('pending_payment')

  await page.getByRole('button', { name: 'Pay deposit now' }).click()
  const checkout: HostedCheckout = await railDriver(rail).onCheckout(page)
  const row = await prisma.tableReservation.findUniqueOrThrow({ where: { id: pending.id } })
  expect(row.paymentRef).toBe(checkout.paymentRef)
  return {
    rail,
    site,
    restaurant,
    anonId,
    email,
    date,
    tableReservationId: pending.id,
    depositAmount: DEPOSIT_AMOUNT,
    checkout,
    createBody: { kind: 'table-deposit', tableReservationId: pending.id, anonId } as CreateBody,
  }
}

// ─── What the provider charges ───────────────────────────────────────────────

const cents = (n: number) => Math.round(n * 100)

/**
 * The hosted checkout charges the guest venue amount + Sunbnb fee, and — where the provider can
 * be asked (Mollie `applicationFee`) — the platform's cut on the payment is exactly the fee.
 */
export function expectProviderCharge(checkout: HostedCheckout, venueAmount: number, fee: number): void {
  expect(cents(checkout.amount), 'the provider charges venue amount + fee (cents)').toBe(cents(venueAmount + fee))
  if (checkout.platformFee !== undefined) {
    expect(cents(checkout.platformFee), 'the platform fee on the provider payment = the guest fee (cents)').toBe(cents(fee))
  }
}
