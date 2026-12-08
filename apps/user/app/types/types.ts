export interface Product {

  id: string

  name: string
  description?: string | null
  imageUrl?: string | null
  price: number
  tax: number
  totalPrice: number
  category?: string | null
  soldOut?: boolean
  prepTime?: number | null

}

export interface Order {

  id: string

  userId?: string | null
  anonId?: string | null
  // Nullable since dine-in v2: standalone-restaurant tab orders have no site.
  siteId: string | null
  
  status : string     

  price: number
  tax: number
  totalPrice: number

  paymentRef?: string | null
  paymentAmount?: number | null
  /** The Sunbnb service fee the guest paid on top of `paymentAmount` (null = legacy payable). */
  guestServiceFee?: number | null

  notes?: string | null
  rejectReason?: string | null
  acceptedAt?: Date | string | null
  readyAt?: Date | string | null
  deliveredAt?: Date | string | null

  orderItems: OrderItem[]

}

interface OrderItem {

  id: string

  orderId: string
  productId: string

  quantity: number
  name: string
  price: number
  tax: number
  totalPrice: number
  notes?: string | null
  category?: string | null

}

export interface Invoice {
  id: string
  issuerType?: string
  /** 'GUEST' on the Sunbnb service-fee invoice the guest paid (track 035); null otherwise. */
  recipientType?: string | null
  /** Set on a credit note (refund); the id of the sale invoice it reverses. */
  creditsInvoiceId?: string | null
  totalCharge: number
  totalTax: number
  totalAmount: number
  issuerVatNumber?: string | null
  issuerCompanyName?: string | null
  issuerCompanyAddress?: string | null
  invoiceNumber?: string | null
  invoiceLines: {
    id: string
    description: string | null
    charge: number
    vatRate: number | null
    tax: number
    amount: number
  }[]
}
