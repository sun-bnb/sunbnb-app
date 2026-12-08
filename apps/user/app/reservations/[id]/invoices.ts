/**
 * Which of a payable's invoices is "the receipt". A fully refunded online payment carries credit
 * notes next to the sale (a negative PARTNER invoice for the venue, a negative PLATFORM/GUEST one
 * for the service fee), each with `creditsInvoiceId` set. The receipt and the guest-fee line
 * always point at the SALE; the guest UI has no separate credit-note document, so credit notes
 * are never picked here. Mirrors `partnerInvoiceOf` in `@repo/data/receipt`.
 */
interface PickableInvoice {
  issuerType?: string
  recipientType?: string | null
  creditsInvoiceId?: string | null
}

const isSale = (i: PickableInvoice) => !i.creditsInvoiceId

export function pickSaleInvoices<T extends PickableInvoice>(invoices: T[] | undefined): {
  partnerInvoice: T | undefined
  guestFeeInvoice: T | undefined
} {
  const sales = (invoices ?? []).filter(isSale)
  return {
    partnerInvoice: sales.find((i) => i.issuerType === 'PARTNER'),
    guestFeeInvoice: sales.find((i) => i.issuerType === 'PLATFORM' && i.recipientType === 'GUEST'),
  }
}
