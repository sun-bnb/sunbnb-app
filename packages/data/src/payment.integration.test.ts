import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

// Mock email modules to prevent real email sends
vi.mock('./email', () => ({
  sendEmail: vi.fn().mockResolvedValue({ id: 'mock-email' }),
}))
vi.mock('./reservation-emails', () => ({
  sendConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./rental-emails', () => ({
  sendRentalConfirmationEmail: vi.fn().mockResolvedValue(undefined),
}))

import { cleanDatabase, disconnectDatabase, prisma } from './test/setup'
import {
  createTestUser,
  createTestPartnerAccount,
  createTestSite,
  createTestSettings,
  createTestServiceFee,
  createTestInventoryItem,
  createTestReservation,
  createTestOrder,
  createTestOrderItem,
  createTestProduct,
  createTestRentalItem,
  createTestRentalBooking,
  resetCounter,
} from './test/fixtures'
import {
  processConfirmedReservation,
  processConfirmedOrder,
  processConfirmedRentalBooking,
  processCashRentalBooking,
  computeVatAndBaseAmounts,
} from './payment'
import { sendRentalConfirmationEmail } from './rental-emails'
import { RESERVATION_COMPLETE, ORDER_COMPLETE, RENTAL_COMPLETE } from './reservation-status'

beforeEach(async () => {
  await cleanDatabase()
  resetCounter()
})

afterAll(async () => {
  await disconnectDatabase()
})

// ─── processConfirmedReservation ────────────────────────────────────────────

describe('processConfirmedReservation', () => {
  async function setupReservation(overrides?: {
    siteOverrides?: Record<string, any>
    feeOverrides?: Record<string, any>
    itemOverrides?: Array<Record<string, any>>
    reservationOverrides?: Record<string, any>
  }) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, overrides?.siteOverrides)
    const settings = await createTestSettings()
    const fee = await createTestServiceFee(settings.id, overrides?.feeOverrides)

    const item1Overrides = overrides?.itemOverrides?.[0] ?? {}
    const item2Overrides = overrides?.itemOverrides?.[1] ?? {}
    const item1 = await createTestInventoryItem(user.id, site.id, {
      number: 1,
      ...item1Overrides,
    })
    const item2 = await createTestInventoryItem(user.id, site.id, {
      number: 2,
      ...item2Overrides,
    })

    const reservation = await createTestReservation(
      user.id,
      site.id,
      [item1.id, item2.id],
      overrides?.reservationOverrides
    )

    return { user, partner, site, settings, fee, item1, item2, reservation }
  }

  it('creates PARTNER and PLATFORM invoices with correct amounts', async () => {
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
      orderBy: { issuerType: 'asc' },
    })

    expect(invoices).toHaveLength(2)

    const partnerInvoice = invoices.find((i) => i.issuerType === 'PARTNER')!
    const platformInvoice = invoices.find((i) => i.issuerType === 'PLATFORM')!

    // Agent model: PARTNER invoice is GROSS — 2 items × 10.0 = 20.0 (full price
    // the consumer paid). Commission (2 × 1.0 = 2.0) is billed separately.
    expect(partnerInvoice.totalAmount).toBe(20.0)
    expect(platformInvoice.totalAmount).toBe(1.0) // fixed EUR 1.00 once per payment (2 beds)
  })

  it('creates correct invoice lines per sunbed item', async () => {
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
      include: { invoiceLines: true },
    })

    const partnerInvoice = invoices.find((i) => i.issuerType === 'PARTNER')!
    const platformInvoice = invoices.find((i) => i.issuerType === 'PLATFORM')!

    // One line per sunbed, at the full listed price (gross)
    expect(partnerInvoice.invoiceLines).toHaveLength(2)
    for (const line of partnerInvoice.invoiceLines) {
      expect(line.amount).toBe(10.0) // full listed price
      expect(line.vatRate).toBe(25.5)
      expect(line.productCode).toBe('sunbed-rental')
    }

    // Single fee line
    expect(platformInvoice.invoiceLines).toHaveLength(1)
    expect(platformInvoice.invoiceLines[0]!.amount).toBe(1.0) // fixed EUR 1.00 once per payment (2 beds)
    expect(platformInvoice.invoiceLines[0]!.productCode).toBe('sunbnb-service-fee')
  })

  it('sets reservation status to complete', async () => {
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const updated = await prisma.reservation.findUnique({
      where: { id: reservation.id },
    })
    expect(updated!.status).toBe(RESERVATION_COMPLETE)
  })

  it('computes VAT reverse calculation correctly on invoice lines', async () => {
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    const line = partnerInvoice!.invoiceLines[0]!
    // 10.0 at 25.5%: base = round(10.0 / 1.255)
    const expected = computeVatAndBaseAmounts(10.0, 25.5)
    expect(line.charge).toBe(expected.baseAmount)
    expect(line.tax).toBe(expected.vatAmount)
  })

  it('is idempotent — calling twice does not create duplicate invoices', async () => {
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)
    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
    })
    expect(invoices).toHaveLength(2)
  })

  it('skips processing when status is already complete', async () => {
    const { reservation } = await setupReservation({
      reservationOverrides: { status: 'complete' },
    })

    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
    })
    expect(invoices).toHaveLength(0)
  })

  it('chains invoice hashes correctly across sequential reservations', async () => {
    const { reservation: res1, user, site } = await setupReservation()

    await processConfirmedReservation(res1.id)

    // Create second reservation
    const item3 = await createTestInventoryItem(user.id, site.id, { number: 3 })
    const item4 = await createTestInventoryItem(user.id, site.id, { number: 4 })
    const res2 = await createTestReservation(user.id, site.id, [item3.id, item4.id])

    await processConfirmedReservation(res2.id)

    const partnerInvoices = await prisma.invoice.findMany({
      where: { issuerType: 'PARTNER' },
      orderBy: { invoiceNumber: 'asc' },
    })

    expect(partnerInvoices).toHaveLength(2)
    expect(partnerInvoices[1]!.previousHash).toBe(partnerInvoices[0]!.hash)
  })

  it('an UNCONFIGURED platform still writes the receipt, and skips only the commission', async () => {
    // The trade this encodes: a PARTNER receipt is the consumer's legally
    // required document, while the PLATFORM commission invoice is B2B
    // bookkeeping between us and the partner that can be back-filled. So OUR
    // missing configuration must never destroy THEIR document.
    //
    // This is not hypothetical. The fee-context bootstrap creates a Settings
    // row with no company name and no tax id, and that is how PLATFORM-2026-00001
    // reached production naming "Platform Operator" with a NULL tax id — a
    // placeholder on a real invoice, inside the hash chain that certified it.
    const { reservation } = await setupReservation()

    // Strip the platform's identity, leaving the VAT rate the fee cascade needs.
    await prisma.settings.updateMany({ data: { companyName: null, vatId: null } })

    await expect(processConfirmedReservation(reservation.id)).resolves.not.toThrow()

    const partner = await prisma.invoice.findMany({ where: { issuerType: 'PARTNER' } })
    const platform = await prisma.invoice.findMany({ where: { issuerType: 'PLATFORM' } })

    expect(partner).toHaveLength(1)
    expect(platform).toHaveLength(0)

    // And the receipt that WAS written is a real one, not a placeholder.
    expect(partner[0]!.invoiceNumber).toBeTruthy()
    expect(partner[0]!.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('never issues a PLATFORM invoice naming the placeholder identity', async () => {
    // The specific defect: "Platform Operator" is the DEFAULTS constant, not a
    // company. If it ever appears as an issuer again, this fails.
    const { reservation } = await setupReservation()
    await prisma.settings.updateMany({ data: { companyName: null, vatId: null } })
    await processConfirmedReservation(reservation.id)

    const placeholders = await prisma.invoice.findMany({
      where: { issuerCompanyName: 'Platform Operator' },
    })
    expect(placeholders).toHaveLength(0)
  })

  it('generates sequential invoice numbers', async () => {
    const { reservation: res1, user, site } = await setupReservation()

    await processConfirmedReservation(res1.id)

    const item3 = await createTestInventoryItem(user.id, site.id, { number: 3 })
    const item4 = await createTestInventoryItem(user.id, site.id, { number: 4 })
    const res2 = await createTestReservation(user.id, site.id, [item3.id, item4.id])

    await processConfirmedReservation(res2.id)

    const year = new Date().getFullYear()
    const partnerInvoices = await prisma.invoice.findMany({
      where: { issuerType: 'PARTNER' },
      orderBy: { invoiceNumber: 'asc' },
    })

    // Sequential WITHIN this issuer's own F series — the whole point of
    // per-issuer numbering is that another partner's sales cannot appear
    // between these two.
    expect(partnerInvoices[0]!.invoiceNumber).toMatch(new RegExp(`^[A-Z0-9]+-F-${year}-00001$`))
    expect(partnerInvoices[1]!.invoiceNumber).toMatch(new RegExp(`^[A-Z0-9]+-F-${year}-00002$`))
  })

  it('handles percentage-based service fee', async () => {
    const { reservation } = await setupReservation({
      feeOverrides: {
        chargeType: 'percentage',
        percentage: 10,
        feeAmount: null,
      },
    })

    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
    })

    const partnerInvoice = invoices.find((i) => i.issuerType === 'PARTNER')!
    const platformInvoice = invoices.find((i) => i.issuerType === 'PLATFORM')!

    // 10% of 10.0 per item = 1.0 per item, 2.0 total commission.
    // PARTNER invoice is gross: 2 × 10.0 = 20.0.
    expect(platformInvoice.totalAmount).toBe(2.0)
    expect(partnerInvoice.totalAmount).toBe(20.0)
  })

  it('uses item-level price when set, falls back to site price', async () => {
    const { reservation } = await setupReservation({
      itemOverrides: [{ price: 15.0 }, {}], // item1 = 15.0, item2 = null → site price 10.0
      reservationOverrides: { paymentAmount: 25.0 },
    })

    await processConfirmedReservation(reservation.id)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    const amounts = partnerInvoice!.invoiceLines
      .map((l) => l.amount)
      .sort((a, b) => a - b)

    // Gross (full listed price): item2 = 10.0, item1 = 15.0
    expect(amounts).toEqual([10.0, 15.0])
  })

  it('throws for non-existent reservation', async () => {
    await expect(
      processConfirmedReservation('nonexistent-id')
    ).rejects.toThrow('Reservation not found')
  })

  it('sets the partner as recipient (bill-to) on the commission invoice', async () => {
    const { reservation, partner } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const platformInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PLATFORM' },
    })

    // The PLATFORM invoice is a B2B commission billed TO the partner.
    expect(platformInvoice!.recipientCompanyName).toBe(partner.company)
    expect(platformInvoice!.recipientVatNumber).toBe(partner.businessId)
    expect(platformInvoice!.recipientCompanyAddress).toBe(partner.address)
    // Same-country (partner has no country set → falls back to local VAT).
    expect(platformInvoice!.reverseCharge).toBe(false)
    expect(platformInvoice!.totalTax).toBeGreaterThan(0)
  })

  it('reverse-charges the commission for a cross-border EU partner', async () => {
    const user = await createTestUser()
    // Partner VAT-registered in ES; platform (settings) is FI → cross-border B2B.
    await createTestPartnerAccount(user.id, {
      country: 'ES',
      businessId: 'ESX1234567B',
    })
    const site = await createTestSite(user.id)
    const settings = await createTestSettings() // country: 'FI'
    await createTestServiceFee(settings.id)
    const item1 = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const reservation = await createTestReservation(user.id, site.id, [item1.id], {
      paymentAmount: 10.0,
    })

    await processConfirmedReservation(reservation.id)

    const platformInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PLATFORM' },
      include: { invoiceLines: true },
    })

    // Reverse charge: 0 VAT, partner self-accounts; commission amount unchanged.
    expect(platformInvoice!.reverseCharge).toBe(true)
    expect(platformInvoice!.totalTax).toBe(0)
    expect(platformInvoice!.totalAmount).toBe(1.0)
    expect(platformInvoice!.invoiceLines[0]!.tax).toBe(0)
    expect(platformInvoice!.invoiceLines[0]!.vatRate).toBe(0)

    // The partner sale (PARTNER invoice) is unaffected — still gross.
    const partnerInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PARTNER' },
    })
    expect(partnerInvoice!.totalAmount).toBe(10.0)
  })

  // ── Cash / walk-in receipt path (skipCommission: true) ──────────────────

  it('cash path: creates exactly ONE PARTNER invoice, no PLATFORM invoice', async () => {
    // Multi-seat paid-in-cash reservation
    const { reservation } = await setupReservation({
      reservationOverrides: { status: 'paid-in-cash', paymentAmount: 20.0 },
    })

    await processConfirmedReservation(reservation.id, { skipCommission: true })

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
      include: { invoiceLines: true },
    })

    // Exactly one invoice — PARTNER only
    expect(invoices).toHaveLength(1)
    const partnerInvoice = invoices[0]!
    expect(partnerInvoice.issuerType).toBe('PARTNER')

    // Per-item product lines (2 sunbeds × 10.0)
    expect(partnerInvoice.invoiceLines).toHaveLength(2)
    for (const line of partnerInvoice.invoiceLines) {
      expect(line.productCode).toBe('sunbed-rental')
      expect(line.amount).toBe(10.0) // full listed price per item
      expect(line.vatRate).toBe(25.5)
      const expected = computeVatAndBaseAmounts(10.0, 25.5)
      expect(line.charge).toBe(expected.baseAmount)
      expect(line.tax).toBe(expected.vatAmount)
    }

    // Invoice totals — gross consumer payment
    expect(partnerInvoice.totalAmount).toBe(20.0)
    const expectedTotals = computeVatAndBaseAmounts(20.0, 25.5)
    expect(partnerInvoice.totalCharge).toBe(expectedTotals.baseAmount)
    expect(partnerInvoice.totalTax).toBe(expectedTotals.vatAmount)

    // Invoice has a number and hash
    expect(partnerInvoice.invoiceNumber).toMatch(/^[A-Z0-9]+-F-\d{4}-\d{5}$/)
    expect(partnerInvoice.hash).toBeTruthy()
  })

  it('cash path: reservation status stays paid-in-cash (not mutated to complete)', async () => {
    const { reservation } = await setupReservation({
      reservationOverrides: { status: 'paid-in-cash', paymentAmount: 20.0 },
    })

    await processConfirmedReservation(reservation.id, { skipCommission: true })

    const updated = await prisma.reservation.findUnique({ where: { id: reservation.id } })
    expect(updated!.status).toBe('paid-in-cash')
  })

  it('cash path: idempotent — calling twice yields exactly one PARTNER invoice', async () => {
    const { reservation } = await setupReservation({
      reservationOverrides: { status: 'paid-in-cash', paymentAmount: 20.0 },
    })

    await processConfirmedReservation(reservation.id, { skipCommission: true })
    await processConfirmedReservation(reservation.id, { skipCommission: true })

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
    })
    expect(invoices).toHaveLength(1)
  })

  it('cash path with invoicedAt: invoice date and number year match the override', async () => {
    const { reservation } = await setupReservation({
      reservationOverrides: { status: 'paid-in-cash', paymentAmount: 20.0 },
    })

    // Use a date whose year differs from the current year to prove the year is
    // threaded through — pick the previous year so it's always in the past.
    const pastYear = new Date().getFullYear() - 1
    const pastDate = new Date(`${pastYear}-06-15T12:00:00.000Z`)

    await processConfirmedReservation(reservation.id, {
      skipCommission: true,
      invoicedAt: pastDate,
    })

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { reservationId: reservation.id, issuerType: 'PARTNER' },
    })

    expect(partnerInvoice!.invoicedAt.toISOString()).toBe(pastDate.toISOString())
    // Invoice number must carry the past year, not the current year
    expect(partnerInvoice!.invoiceNumber).toMatch(
      new RegExp(`^[A-Z0-9]+-F-${pastYear}-\\d{5}$`)
    )
  })

  it('cash path: default path still creates BOTH PARTNER and PLATFORM invoices (backward-compat)', async () => {
    // A normal online reservation (status pending, no opts) must still produce 2 invoices.
    const { reservation } = await setupReservation()

    await processConfirmedReservation(reservation.id)

    const invoices = await prisma.invoice.findMany({
      where: { reservationId: reservation.id },
    })
    expect(invoices).toHaveLength(2)
    expect(invoices.map((i) => i.issuerType).sort()).toEqual(['PARTNER', 'PLATFORM'])

    const updated = await prisma.reservation.findUnique({ where: { id: reservation.id } })
    expect(updated!.status).toBe(RESERVATION_COMPLETE)
  })
})

// ─── processConfirmedOrder ──────────────────────────────────────────────────

describe('processConfirmedOrder', () => {
  async function setupOrder(overrides?: {
    feeOverrides?: Record<string, any>
    orderItemsConfig?: Array<{
      name: string
      price: number
      tax: number
      totalPrice: number
      quantity: number
    }>
  }) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id)
    const settings = await createTestSettings()
    const fee = await createTestServiceFee(settings.id, {
      serviceCode: 'food-and-beverage',
      ...overrides?.feeOverrides,
    })

    const items = overrides?.orderItemsConfig ?? [
      { name: 'Beer', price: 7.0, tax: 14, totalPrice: 7.0, quantity: 1 },
      { name: 'Cocktail', price: 12.0, tax: 24, totalPrice: 12.0, quantity: 1 },
    ]

    const totalPrice = items.reduce((sum, i) => sum + i.totalPrice, 0)
    const order = await createTestOrder(user.id, site.id, {
      price: totalPrice,
      tax: 0,
      totalPrice,
      paymentAmount: totalPrice,
    })

    const product = await createTestProduct(site.id)

    const orderItems = []
    for (const item of items) {
      const oi = await createTestOrderItem(order.id, product.id, item)
      orderItems.push(oi)
    }

    return { user, partner, site, settings, fee, order, orderItems }
  }

  it('creates PARTNER and PLATFORM invoices', async () => {
    const { order } = await setupOrder()

    await processConfirmedOrder(order.id)

    const invoices = await prisma.invoice.findMany({
      where: { orderId: order.id },
    })
    expect(invoices).toHaveLength(2)
    expect(invoices.map((i) => i.issuerType).sort()).toEqual([
      'PARTNER',
      'PLATFORM',
    ])
  })

  it('uses per-item VAT rate on invoice lines', async () => {
    const { order } = await setupOrder()

    await processConfirmedOrder(order.id)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { orderId: order.id, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    const vatRates = partnerInvoice!.invoiceLines
      .map((l) => l.vatRate)
      .sort((a, b) => (a ?? 0) - (b ?? 0))

    expect(vatRates).toEqual([14, 24])
  })

  it('books partner lines gross and commission separately', async () => {
    const { order } = await setupOrder()

    await processConfirmedOrder(order.id)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { orderId: order.id, issuerType: 'PARTNER' },
    })
    const platformInvoice = await prisma.invoice.findFirst({
      where: { orderId: order.id, issuerType: 'PLATFORM' },
    })

    // Agent model: PARTNER invoice is gross — Beer 7.0 + Cocktail 12.0 = 19.0
    // (the full prices the consumer paid). Commission (fixed 1.0) is billed
    // separately to the partner on the PLATFORM invoice.
    expect(platformInvoice!.totalAmount).toBe(1.0)
    expect(partnerInvoice!.totalAmount).toBe(19.0)
  })

  it('is idempotent — calling twice creates only 2 invoices', async () => {
    const { order } = await setupOrder()

    await processConfirmedOrder(order.id)
    await processConfirmedOrder(order.id)

    const invoices = await prisma.invoice.findMany({
      where: { orderId: order.id },
    })
    expect(invoices).toHaveLength(2)
  })

  it('sets order status to complete', async () => {
    const { order } = await setupOrder()

    await processConfirmedOrder(order.id)

    const updated = await prisma.order.findUnique({ where: { id: order.id } })
    expect(updated!.status).toBe(ORDER_COMPLETE)
  })

  it('throws for non-existent order', async () => {
    await expect(processConfirmedOrder('nonexistent-id')).rejects.toThrow(
      'Order not found'
    )
  })

  it('maintains hash chain across reservation and order invoices', async () => {
    // Process a reservation first to establish chain
    const user = await createTestUser()
    await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id)
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id)
    await createTestServiceFee(settings.id, {
      serviceCode: 'food-and-beverage',
    })

    const item1 = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const item2 = await createTestInventoryItem(user.id, site.id, { number: 2 })
    const reservation = await createTestReservation(user.id, site.id, [
      item1.id,
      item2.id,
    ])
    await processConfirmedReservation(reservation.id)

    // Now process an order
    const product = await createTestProduct(site.id)
    const order = await createTestOrder(user.id, site.id, {
      price: 10.0,
      tax: 14,
      totalPrice: 10.0,
      paymentAmount: 10.0,
    })
    await createTestOrderItem(order.id, product.id, {
      name: 'Beer',
      price: 10.0,
      tax: 14,
      totalPrice: 10.0,
    })
    await processConfirmedOrder(order.id)

    // Check PARTNER chain
    const partnerInvoices = await prisma.invoice.findMany({
      where: { issuerType: 'PARTNER' },
      orderBy: { invoiceNumber: 'asc' },
    })
    expect(partnerInvoices).toHaveLength(2)
    expect(partnerInvoices[1]!.previousHash).toBe(partnerInvoices[0]!.hash)
  })
})

// ─── processConfirmedRentalBooking ──────────────────────────────────────────

describe('processConfirmedRentalBooking', () => {
  const mockSendRentalConfirmationEmail = vi.mocked(sendRentalConfirmationEmail)

  async function setupRental(overrides?: {
    siteOverrides?: Record<string, any>
    feeOverrides?: Record<string, any>
    bookingOverrides?: Record<string, any>
    rentalItemOverrides?: Record<string, any>
  }) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, {
      rentalVat: 25.5,
      ...overrides?.siteOverrides,
    })
    const settings = await createTestSettings()
    const fee = await createTestServiceFee(settings.id, {
      serviceCode: 'equipment-rental',
      chargeType: 'fixed',
      feeAmount: 1.0,
      ...overrides?.feeOverrides,
    })
    const rentalItem = await createTestRentalItem(site.id, {
      name: 'Surfboard',
      ...overrides?.rentalItemOverrides,
    })
    const paymentRef = `pi_demo_${Date.now()}`
    const booking = await createTestRentalBooking(user.id, site.id, rentalItem.id, {
      paymentRef,
      status: 'pending',
      paymentAmount: 10.0,
      totalPrice: 10.0,
      ...overrides?.bookingOverrides,
    })

    return { user, partner, site, settings, fee, rentalItem, booking, paymentRef }
  }

  beforeEach(() => {
    mockSendRentalConfirmationEmail.mockClear()
  })

  it('creates PARTNER and PLATFORM invoices with correct amounts', async () => {
    const { paymentRef } = await setupRental()

    await processConfirmedRentalBooking(paymentRef)

    const invoices = await prisma.invoice.findMany({
      where: { paymentRef },
    })

    expect(invoices).toHaveLength(2)
    const partnerInvoice = invoices.find((i) => i.issuerType === 'PARTNER')!
    const platformInvoice = invoices.find((i) => i.issuerType === 'PLATFORM')!

    // Agent model: PARTNER is GROSS (10.0 full consumer price), PLATFORM is commission (1.0)
    expect(partnerInvoice.totalAmount).toBe(10.0)
    expect(platformInvoice.totalAmount).toBe(1.0)
  })

  it('creates one invoice line per rental booking', async () => {
    const { paymentRef, user, site, rentalItem } = await setupRental()

    // Add a second booking to the same paymentRef
    await createTestRentalBooking(user.id, site.id, rentalItem.id, {
      paymentRef,
      status: 'pending',
      paymentAmount: 15.0,
      totalPrice: 15.0,
    })

    await processConfirmedRentalBooking(paymentRef)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { paymentRef, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    // One line per booking
    expect(partnerInvoice!.invoiceLines).toHaveLength(2)
    const amounts = partnerInvoice!.invoiceLines.map((l) => l.amount).sort((a, b) => a - b)
    expect(amounts).toEqual([10.0, 15.0])
  })

  it('marks all bookings in the group as complete', async () => {
    const { paymentRef, booking } = await setupRental()

    await processConfirmedRentalBooking(paymentRef)

    const updated = await prisma.rentalBooking.findUnique({ where: { id: booking.id } })
    expect(updated!.status).toBe(RENTAL_COMPLETE)
  })

  it('is idempotent — calling twice does not create duplicate invoices', async () => {
    const { paymentRef } = await setupRental()

    await processConfirmedRentalBooking(paymentRef)
    await processConfirmedRentalBooking(paymentRef)

    const invoices = await prisma.invoice.findMany({ where: { paymentRef } })
    expect(invoices).toHaveLength(2)
  })

  it('skips processing when all bookings are already complete', async () => {
    const { paymentRef } = await setupRental({
      bookingOverrides: { status: RENTAL_COMPLETE },
    })

    await processConfirmedRentalBooking(paymentRef)

    const invoices = await prisma.invoice.findMany({ where: { paymentRef } })
    expect(invoices).toHaveLength(0)
  })

  it('calls sendRentalConfirmationEmail after invoices are created', async () => {
    const { paymentRef, booking } = await setupRental()

    await processConfirmedRentalBooking(paymentRef)

    // Email is called asynchronously (fire-and-forget), so allow the microtask queue to flush
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(mockSendRentalConfirmationEmail).toHaveBeenCalledOnce()
    expect(mockSendRentalConfirmationEmail).toHaveBeenCalledWith(booking.id)
  })

  it('does not call sendRentalConfirmationEmail when already complete (idempotent skip)', async () => {
    const { paymentRef } = await setupRental({
      bookingOverrides: { status: RENTAL_COMPLETE },
    })

    await processConfirmedRentalBooking(paymentRef)

    // No invoice created = no email sent
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockSendRentalConfirmationEmail).not.toHaveBeenCalled()
  })

  it('throws for non-existent paymentRef', async () => {
    await expect(
      processConfirmedRentalBooking('nonexistent-ref')
    ).rejects.toThrow('No rental bookings found for paymentRef')
  })

  it('computes VAT reverse calculation correctly on partner invoice lines', async () => {
    const { paymentRef } = await setupRental()

    await processConfirmedRentalBooking(paymentRef)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { paymentRef, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    const line = partnerInvoice!.invoiceLines[0]!
    // 10.0 at 25.5%: base = round(10.0 / 1.255)
    const expected = computeVatAndBaseAmounts(10.0, 25.5)
    expect(line.charge).toBe(expected.baseAmount)
    expect(line.tax).toBe(expected.vatAmount)
    expect(line.vatRate).toBe(25.5)
  })
})

// ─── processConfirmedOrder — cash path ──────────────────────────────────────

describe('processConfirmedOrder — cash path (skipCommission: true)', () => {
  async function setupCashOrder(overrides?: {
    feeOverrides?: Record<string, any>
    orderItemsConfig?: Array<{
      name: string
      price: number
      tax: number
      totalPrice: number
      quantity: number
    }>
    orderOverrides?: Record<string, any>
  }) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id)
    const settings = await createTestSettings()
    const fee = await createTestServiceFee(settings.id, {
      serviceCode: 'food-and-beverage',
      chargeType: 'fixed',
      feeAmount: 1.0,
      ...overrides?.feeOverrides,
    })

    const items = overrides?.orderItemsConfig ?? [
      { name: 'Beer', price: 7.0, tax: 14, totalPrice: 7.0, quantity: 1 },
      { name: 'Cocktail', price: 12.0, tax: 24, totalPrice: 12.0, quantity: 1 },
    ]

    const totalPrice = items.reduce((sum, i) => sum + i.totalPrice, 0)
    const order = await createTestOrder(user.id, site.id, {
      price: totalPrice,
      tax: 0,
      totalPrice,
      paymentAmount: totalPrice,
      // Cash orders are typically marked complete by staff before receipt is created
      status: 'complete',
      ...overrides?.orderOverrides,
    })

    const product = await createTestProduct(site.id)
    const orderItems = []
    for (const item of items) {
      const oi = await createTestOrderItem(order.id, product.id, item)
      orderItems.push(oi)
    }

    return { user, partner, site, settings, fee, order, orderItems }
  }

  it('cash path: creates exactly ONE PARTNER invoice, no PLATFORM invoice', async () => {
    const { order } = await setupCashOrder()

    await processConfirmedOrder(order.id, { skipCommission: true })

    const invoices = await prisma.invoice.findMany({
      where: { orderId: order.id },
      include: { invoiceLines: true },
    })

    // Exactly one invoice — PARTNER only
    expect(invoices).toHaveLength(1)
    const partnerInvoice = invoices[0]!
    expect(partnerInvoice.issuerType).toBe('PARTNER')

    // Per-item product lines with per-item VAT (not site-wide)
    expect(partnerInvoice.invoiceLines).toHaveLength(2)
    const vatRates = partnerInvoice.invoiceLines
      .map((l) => l.vatRate)
      .sort((a, b) => (a ?? 0) - (b ?? 0))
    expect(vatRates).toEqual([14, 24]) // per-item VAT preserved

    // Check VAT math for Beer line (7.0 at 14%)
    const beerLine = partnerInvoice.invoiceLines.find((l) => l.amount === 7.0)!
    const expectedBeer = computeVatAndBaseAmounts(7.0, 14)
    expect(beerLine.charge).toBe(expectedBeer.baseAmount)
    expect(beerLine.tax).toBe(expectedBeer.vatAmount)

    // Invoice totals — gross consumer payment (Beer 7.0 + Cocktail 12.0 = 19.0)
    expect(partnerInvoice.totalAmount).toBe(19.0)

    // Invoice has a number and hash
    expect(partnerInvoice.invoiceNumber).toMatch(/^[A-Z0-9]+-F-\d{4}-\d{5}$/)
    expect(partnerInvoice.hash).toBeTruthy()
  })

  it('cash path: order status NOT mutated (stays at current status)', async () => {
    const { order } = await setupCashOrder({ orderOverrides: { status: 'complete' } })

    await processConfirmedOrder(order.id, { skipCommission: true })

    const updated = await prisma.order.findUnique({ where: { id: order.id } })
    // Status must stay as-is — NOT advanced to ORDER_COMPLETE by the cash path
    expect(updated!.status).toBe('complete')
  })

  it('cash path: idempotent — calling twice yields exactly one PARTNER invoice', async () => {
    const { order } = await setupCashOrder()

    await processConfirmedOrder(order.id, { skipCommission: true })
    await processConfirmedOrder(order.id, { skipCommission: true })

    const invoices = await prisma.invoice.findMany({ where: { orderId: order.id } })
    expect(invoices).toHaveLength(1)
  })

  it('cash path with invoicedAt: invoice date and number year match the override', async () => {
    const { order } = await setupCashOrder()

    const pastYear = new Date().getFullYear() - 1
    const pastDate = new Date(`${pastYear}-06-15T12:00:00.000Z`)

    await processConfirmedOrder(order.id, { skipCommission: true, invoicedAt: pastDate })

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { orderId: order.id, issuerType: 'PARTNER' },
    })

    expect(partnerInvoice!.invoicedAt.toISOString()).toBe(pastDate.toISOString())
    expect(partnerInvoice!.invoiceNumber).toMatch(
      new RegExp(`^[A-Z0-9]+-F-${pastYear}-\\d{5}$`)
    )
  })

  it('cash path: default path still creates BOTH PARTNER and PLATFORM invoices (backward-compat)', async () => {
    // A normal online order (no opts) must still produce 2 invoices and set status.
    const user = await createTestUser()
    await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id)
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, { serviceCode: 'food-and-beverage' })
    const product = await createTestProduct(site.id)
    const order = await createTestOrder(user.id, site.id, {
      price: 10.0, tax: 0, totalPrice: 10.0, paymentAmount: 10.0,
    })
    await createTestOrderItem(order.id, product.id, {
      name: 'Beer', price: 10.0, tax: 14, totalPrice: 10.0,
    })

    await processConfirmedOrder(order.id)

    const invoices = await prisma.invoice.findMany({ where: { orderId: order.id } })
    expect(invoices).toHaveLength(2)
    expect(invoices.map((i) => i.issuerType).sort()).toEqual(['PARTNER', 'PLATFORM'])

    const updated = await prisma.order.findUnique({ where: { id: order.id } })
    expect(updated!.status).toBe(ORDER_COMPLETE)
  })
})

// ─── processCashRentalBooking ────────────────────────────────────────────────

describe('processCashRentalBooking', () => {
  async function setupCashRental(overrides?: {
    siteOverrides?: Record<string, any>
    bookingOverrides?: Record<string, any>
    rentalItemOverrides?: Record<string, any>
  }) {
    const user = await createTestUser()
    const partner = await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, {
      rentalVat: 25.5,
      ...overrides?.siteOverrides,
    })
    const settings = await createTestSettings()
    // Fee is needed by loadFeeContext bootstrap, but not used by the cash path
    await createTestServiceFee(settings.id, {
      serviceCode: 'equipment-rental',
      chargeType: 'fixed',
      feeAmount: 1.0,
    })
    const rentalItem = await createTestRentalItem(site.id, {
      name: 'Surfboard',
      ...overrides?.rentalItemOverrides,
    })
    // Cash walk-in rental: paymentRef is null, status is paid-in-cash
    const booking = await createTestRentalBooking(user.id, site.id, rentalItem.id, {
      paymentRef: null,
      status: 'paid-in-cash',
      paymentAmount: 10.0,
      totalPrice: 10.0,
      ...overrides?.bookingOverrides,
    })

    return { user, partner, site, settings, rentalItem, booking }
  }

  it('receipt-only: creates exactly ONE PARTNER invoice, no PLATFORM invoice', async () => {
    const { booking } = await setupCashRental()

    await processCashRentalBooking(booking.id)

    const invoices = await prisma.invoice.findMany({
      where: { paymentRef: `cash-rental-${booking.id}` },
      include: { invoiceLines: true },
    })

    expect(invoices).toHaveLength(1)
    const partnerInvoice = invoices[0]!
    expect(partnerInvoice.issuerType).toBe('PARTNER')

    // Single equipment line at the full listed price (gross)
    expect(partnerInvoice.invoiceLines).toHaveLength(1)
    const line = partnerInvoice.invoiceLines[0]!
    expect(line.productCode).toBe('equipment-rental')
    expect(line.amount).toBe(10.0)
    expect(line.vatRate).toBe(25.5)

    // Correct reverse-VAT on the line
    const expected = computeVatAndBaseAmounts(10.0, 25.5)
    expect(line.charge).toBe(expected.baseAmount)
    expect(line.tax).toBe(expected.vatAmount)

    // Invoice totals
    expect(partnerInvoice.totalAmount).toBe(10.0)
    expect(partnerInvoice.totalCharge).toBe(expected.baseAmount)
    expect(partnerInvoice.totalTax).toBe(expected.vatAmount)

    // Invoice has a number and hash
    expect(partnerInvoice.invoiceNumber).toMatch(/^[A-Z0-9]+-F-\d{4}-\d{5}$/)
    expect(partnerInvoice.hash).toBeTruthy()
  })

  it('source row status NOT mutated (booking stays at paid-in-cash)', async () => {
    const { booking } = await setupCashRental()

    await processCashRentalBooking(booking.id)

    const updated = await prisma.rentalBooking.findUnique({ where: { id: booking.id } })
    expect(updated!.status).toBe('paid-in-cash')
  })

  it('idempotent — calling twice yields exactly one PARTNER invoice', async () => {
    const { booking } = await setupCashRental()

    await processCashRentalBooking(booking.id)
    await processCashRentalBooking(booking.id)

    const invoices = await prisma.invoice.findMany({
      where: { paymentRef: `cash-rental-${booking.id}` },
    })
    expect(invoices).toHaveLength(1)
  })

  it('invoicedAt override: invoice date and number year match the override', async () => {
    const { booking } = await setupCashRental()

    const pastYear = new Date().getFullYear() - 1
    const pastDate = new Date(`${pastYear}-06-15T12:00:00.000Z`)

    await processCashRentalBooking(booking.id, { invoicedAt: pastDate })

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { paymentRef: `cash-rental-${booking.id}`, issuerType: 'PARTNER' },
    })

    expect(partnerInvoice!.invoicedAt.toISOString()).toBe(pastDate.toISOString())
    expect(partnerInvoice!.invoiceNumber).toMatch(
      new RegExp(`^[A-Z0-9]+-F-${pastYear}-\\d{5}$`)
    )
  })

  it('uses rentalVat for VAT calculation, falls back to site vat', async () => {
    // Site with no rentalVat — should fall back to site.vat
    const { booking } = await setupCashRental({
      siteOverrides: { rentalVat: null, vat: 14 },
    })

    await processCashRentalBooking(booking.id)

    const partnerInvoice = await prisma.invoice.findFirst({
      where: { paymentRef: `cash-rental-${booking.id}`, issuerType: 'PARTNER' },
      include: { invoiceLines: true },
    })

    const line = partnerInvoice!.invoiceLines[0]!
    expect(line.vatRate).toBe(14)
    const expected = computeVatAndBaseAmounts(10.0, 14)
    expect(line.charge).toBe(expected.baseAmount)
    expect(line.tax).toBe(expected.vatAmount)
  })

  it('throws for non-existent booking id', async () => {
    await expect(
      processCashRentalBooking('nonexistent-id')
    ).rejects.toThrow('RentalBooking not found')
  })

  it('backward-compat: processConfirmedRentalBooking (online path) still creates PARTNER+PLATFORM invoices', async () => {
    // Verify the paymentRef-keyed online function is unaffected by the new sibling.
    const user = await createTestUser()
    await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, { rentalVat: 25.5 })
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, {
      serviceCode: 'equipment-rental',
      chargeType: 'fixed',
      feeAmount: 1.0,
    })
    const rentalItem = await createTestRentalItem(site.id, { name: 'Kayak' })
    const paymentRef = `pi_demo_${Date.now()}`
    await createTestRentalBooking(user.id, site.id, rentalItem.id, {
      paymentRef,
      status: 'pending',
      paymentAmount: 10.0,
      totalPrice: 10.0,
    })

    await processConfirmedRentalBooking(paymentRef)

    const invoices = await prisma.invoice.findMany({ where: { paymentRef } })
    expect(invoices).toHaveLength(2)
    expect(invoices.map((i) => i.issuerType).sort()).toEqual(['PARTNER', 'PLATFORM'])
  })
})

// ─── Stripe: processing pass-through on the PLATFORM invoice (track 028, P3a) ──

describe('PLATFORM invoice — Stripe processing pass-through', () => {
  async function setup(opts: { paymentRef: string; feeAmount?: number }) {
    const user = await createTestUser()
    await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id)
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, opts.feeAmount === undefined ? undefined : { feeAmount: opts.feeAmount })
    const item1 = await createTestInventoryItem(user.id, site.id, { number: 1 })
    const item2 = await createTestInventoryItem(user.id, site.id, { number: 2 })
    return createTestReservation(user.id, site.id, [item1.id, item2.id], { paymentRef: opts.paymentRef })
  }

  const platformOf = (reservationId: string) =>
    prisma.invoice.findFirst({
      where: { reservationId, issuerType: 'PLATFORM' },
      include: { invoiceLines: { orderBy: { amount: 'desc' } } },
    })

  it('Stripe ref: commission line + VAT-exempt processing line; total = commission + pass-through', async () => {
    const reservation = await setup({ paymentRef: 'stripe_cs_test_1' })
    await processConfirmedReservation(reservation.id)

    const platform = (await platformOf(reservation.id))!
    // 2 items x 10.00 gross = 20.00 -> pass-through round(20 * 1.5% + 0.25) = 0.55; commission 1.00 once per payment
    expect(platform.totalAmount).toBe(1.55)
    expect(platform.processingFee).toBe(0.55)
    expect(platform.invoiceLines).toHaveLength(2)
    const [commission, processing] = platform.invoiceLines
    expect(commission!.productCode).toBe('sunbnb-service-fee')
    expect(commission!.amount).toBe(1.0)
    expect(processing).toMatchObject({
      productCode: 'payment-processing',
      amount: 0.55,
      charge: 0.55,
      tax: 0,
      vatRate: 0,
      description: 'Card payment processing (Stripe)',
    })
    // processing is VAT-exempt: invoice tax equals the commission VAT only
    expect(platform.totalTax).toBe(commission!.tax)
    expect(platform.totalCharge).toBe(Math.round((commission!.charge + 0.55) * 100) / 100)
    // PARTNER stays gross and untouched by the pass-through
    const partner = await prisma.invoice.findFirst({ where: { reservationId: reservation.id, issuerType: 'PARTNER' } })
    expect(partner!.totalAmount).toBe(20.0)
  })

  it('Mollie ref: unchanged — one commission line, no processingFee', async () => {
    const reservation = await setup({ paymentRef: 'tr_abc123' })
    await processConfirmedReservation(reservation.id)

    const platform = (await platformOf(reservation.id))!
    expect(platform.totalAmount).toBe(1.0) // fixed EUR 1.00 once per payment (2 beds)
    expect(platform.processingFee).toBeNull()
    expect(platform.invoiceLines).toHaveLength(1)
    expect(platform.invoiceLines[0]!.productCode).toBe('sunbnb-service-fee')
  })

  it('zero-commission Stripe payment (launch promo): PLATFORM invoice with only the processing line', async () => {
    const reservation = await setup({ paymentRef: 'stripe_cs_test_2', feeAmount: 0 })
    await processConfirmedReservation(reservation.id)

    const platform = (await platformOf(reservation.id))!
    expect(platform.totalAmount).toBe(0.55)
    expect(platform.processingFee).toBe(0.55)
    expect(platform.invoiceLines).toHaveLength(1)
    expect(platform.invoiceLines[0]!.productCode).toBe('payment-processing')
  })

  it('zero-commission Mollie payment still creates no PLATFORM invoice', async () => {
    const reservation = await setup({ paymentRef: 'tr_zero', feeAmount: 0 })
    await processConfirmedReservation(reservation.id)
    expect(await platformOf(reservation.id)).toBeNull()
  })

  it('is idempotent — a second call does not add a second PLATFORM invoice', async () => {
    const reservation = await setup({ paymentRef: 'stripe_cs_test_3' })
    await processConfirmedReservation(reservation.id)
    await processConfirmedReservation(reservation.id)
    const platforms = await prisma.invoice.findMany({ where: { reservationId: reservation.id, issuerType: 'PLATFORM' } })
    expect(platforms).toHaveLength(1)
  })

  it('rental bookings carry the pass-through too', async () => {
    const user = await createTestUser()
    await createTestPartnerAccount(user.id)
    const site = await createTestSite(user.id, { rentalVat: 25.5 })
    const settings = await createTestSettings()
    await createTestServiceFee(settings.id, { serviceCode: 'equipment-rental', chargeType: 'fixed', feeAmount: 1.0 })
    const rentalItem = await createTestRentalItem(site.id, { name: 'Surfboard' })
    const paymentRef = 'stripe_cs_rental_1'
    await createTestRentalBooking(user.id, site.id, rentalItem.id, {
      paymentRef, status: 'pending', paymentAmount: 10.0, totalPrice: 10.0,
    })

    await processConfirmedRentalBooking(paymentRef)

    const platform = await prisma.invoice.findFirst({
      where: { paymentRef, issuerType: 'PLATFORM' },
      include: { invoiceLines: true },
    })
    // round(10 * 1.5% + 0.25) = 0.40; commission 1.00
    expect(platform!.totalAmount).toBe(1.4)
    expect(platform!.processingFee).toBe(0.4)
    expect(platform!.invoiceLines.map((l) => l.productCode).sort()).toEqual(['payment-processing', 'sunbnb-service-fee'])
  })
})
