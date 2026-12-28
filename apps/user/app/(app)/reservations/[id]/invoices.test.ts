import { describe, it, expect } from 'vitest'
import { pickSaleInvoices } from './invoices'

const sale = { id: 'sale', issuerType: 'PARTNER', creditsInvoiceId: null }
const credit = { id: 'credit', issuerType: 'PARTNER', creditsInvoiceId: 'sale' }
const fee = { id: 'fee', issuerType: 'PLATFORM', recipientType: 'GUEST', creditsInvoiceId: null }
const feeCredit = { id: 'feeCredit', issuerType: 'PLATFORM', recipientType: 'GUEST', creditsInvoiceId: 'fee' }

describe('pickSaleInvoices', () => {
  it('picks the sale even when its credit note is listed first', () => {
    expect(pickSaleInvoices([credit, sale]).partnerInvoice?.id).toBe('sale')
    expect(pickSaleInvoices([sale, credit]).partnerInvoice?.id).toBe('sale')
  })
  it('picks the guest-fee sale invoice, never its credit note', () => {
    expect(pickSaleInvoices([feeCredit, fee]).guestFeeInvoice?.id).toBe('fee')
  })
  it('never picks a credit note when no sale exists', () => {
    const r = pickSaleInvoices([credit, feeCredit])
    expect(r.partnerInvoice).toBeUndefined()
    expect(r.guestFeeInvoice).toBeUndefined()
  })
  it('handles undefined', () => {
    expect(pickSaleInvoices(undefined)).toEqual({ partnerInvoice: undefined, guestFeeInvoice: undefined })
  })
})
