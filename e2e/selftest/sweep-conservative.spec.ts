import { test, expect } from '@playwright/test'
import { e2eId, guestEmail } from '../support/ids'
import { prisma } from '../support/prisma'
import { PARTNERS, ensurePartnersForSelftest, seedReservation, seedSeats, seedSite } from '../support/seed'
import { leftovers, sweep } from '../support/sweep'
import { isRemote } from '../support/env'

// The CONSERVATIVE sweep (E2E_TARGET=test) forced onto the LOCAL database with E2E_SWEEP=conservative:
// it must leave every invoice, verifactu record and chain head alone, retire (not delete) a site an
// invoice points at, and delete a site nothing points at. Then the full sweep cleans up.

test.skip(isRemote(), 'self-test: local database only')

const NIF = 'E2ESELFTEST'

async function chains() {
  return JSON.stringify(await prisma.verifactuChain.findMany({ orderBy: { issuerNif: 'asc' } }))
}

test('conservative sweep: invoices and chain heads untouched, invoiced site retired, free site deleted', async () => {
  await ensurePartnersForSelftest()
  const partner = PARTNERS.demo
  const invoiced = await seedSite({ provider: 'demo', paid: true, label: 'Invoiced' })
  const plain = await seedSite({ provider: 'demo', paid: false, label: 'Plain' })
  const seats = await seedSeats(invoiced, 1)
  const reservation = await seedReservation(invoiced, seats, { anonId: e2eId(), paymentAmount: 10, guestEmail: guestEmail('selftest') })
  const invoice = await prisma.invoice.create({
    data: {
      accountId: partner.userId,
      reservationId: reservation.id,
      paymentRef: 'pi_demo_selftest',
      totalCharge: 10,
      totalAmount: 10,
      invoiceNumber: `E2E-SELFTEST-${Date.now()}`,
    },
  })
  const record = await prisma.verifactuRecord.create({
    data: {
      invoiceId: invoice.id,
      recordType: 'ALTA',
      issuerNif: NIF,
      numSerieFactura: 'ST-1',
      fechaExpedicion: '01-01-2026',
      tipoFactura: 'F1',
      huella: 'h',
      huellaInput: 'i',
      chainSeq: 1,
      fechaHoraHusoGenRegistro: '2026-01-01T00:00:00+01:00',
      desglose: {},
      specVersion: 'selftest',
    },
  })
  await prisma.verifactuChain.upsert({
    where: { issuerNif: NIF },
    create: { issuerNif: NIF, lastHuella: 'h', lastChainSeq: 1, lastRecordId: record.id },
    update: { lastHuella: 'h', lastChainSeq: 1, lastRecordId: record.id },
  })

  try {
    const [invoicesBefore, recordsBefore, chainsBefore] = [
      await prisma.invoice.count(),
      await prisma.verifactuRecord.count(),
      await chains(),
    ]
    process.env.E2E_SWEEP = 'conservative'
    const counts = await sweep()

    expect(await prisma.invoice.count(), 'no invoice deleted').toBe(invoicesBefore)
    expect(await prisma.verifactuRecord.count(), 'no verifactu record deleted').toBe(recordsBefore)
    expect(await chains(), 'no chain head moved').toBe(chainsBefore)
    expect((await prisma.invoice.findUnique({ where: { id: invoice.id } }))?.reservationId, 'the invoice keeps its reservation link').toBe(reservation.id)
    expect((await prisma.site.findUnique({ where: { id: invoiced.id } }))?.status, 'the invoiced site is retired, not deleted').toBe('inactive')
    expect(await prisma.reservation.count({ where: { id: reservation.id } }), 'its reservation stays').toBe(1)
    expect(await prisma.site.count({ where: { id: plain.id } }), 'the site no invoice points at is deleted').toBe(0)
    expect(counts.retained).toBeGreaterThanOrEqual(1)
    expect(counts.invoices).toBe(0)
    // A second sweep is a no-op for what stays, and the "leftovers" check accepts retired sites.
    await sweep()
    expect(await prisma.site.count({ where: { id: invoiced.id } })).toBe(1)
    expect((await leftovers()).sites).toBe(0)
  } finally {
    delete process.env.E2E_SWEEP
    await sweep() // the full sweep removes the self-test's own invoice / record / chain row
    await prisma.verifactuChain.deleteMany({ where: { issuerNif: NIF } })
  }
  expect(await prisma.site.count({ where: { id: invoiced.id } }), 'full sweep cleans up').toBe(0)
  expect(await prisma.invoice.count({ where: { id: invoice.id } })).toBe(0)
})
