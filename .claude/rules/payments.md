# Payment Rules

- Never trust client-submitted prices. Always fetch amounts from the database.
- Payment amounts must always be positive and validated before sending to any provider.
- All invoice creation must be idempotent — check for existing invoices before creating new ones, double-check inside the transaction.
- Service fees use a three-tier cascade: site → partnerAccount → settings. Never hardcode fee amounts.
- Guest fee ([[track:035]]): the guest pays the venue price + the resolved fee (once per payment;
  0 if waived; never on cash). `paymentAmount` = venue amount; `guestServiceFee` snapshots the fee
  and invoices/refunds read it, never recompute. Fee = B2C PLATFORM invoice to the guest
  (`recipientType 'GUEST'`, only via `guestFeeInvoiceModel`) — never billed to the venue; exclude
  GUEST from venue-commission reporting. NULL snapshot = legacy payable, old path.
- Refunds are always full and return the guest fee too (`settleGuestFeeRefund`; Mollie: venue balance credit).
- Mollie/PSP processing fees are VAT-exempt — never run reverse-VAT on them; they reconcile via `Invoice.processingFee`, not the VAT total.
- All prices are VAT-inclusive. Use reverse VAT calculation: `baseAmount = round(grossAmount / (1 + vatRate / 100))`.
- Use `round()` from `@repo/data` for all financial calculations (2 decimal places).
- Demo payments use `pi_demo_{timestamp}` prefix. Always check `isDemoPayment()` before calling any provider API.
- Webhooks re-fetch from the provider; the body only names a payment. Mollie: validate the id
  (`/^tr_[A-Za-z0-9]{1,50}$/`). Stripe: verify `stripe-signature`; Connect events need
  `event.account` as `stripeAccount`. Viva webhooks are UNSIGNED: trust only the re-fetch.
- The provider is identified by the `paymentRef` prefix only — use `@repo/data/payment-refs` (`providerFromRef`, `is*Ref`, `isDemoPayment`); never write a private `startsWith('tr_')`-style check.
- Consumer Stripe charges are always **direct charges on the connected account** (`{ stripeAccount }`) — never platform charges ([[track:003]]).
- Stripe processing pass-through rides in `application_fee_amount` and is a VAT-exempt
  `payment-processing` line + `Invoice.processingFee` on a B2B PLATFORM invoice to the venue
  (`payment-providers/fee-policy.ts`, never an inline estimate).
- Every provider payment is a `PaymentAttempt` ([[track:036]]): claim (`claimAttempt`) BEFORE the
  provider call, ref on the attempt before the payable. Paid / failed events go through
  `confirmPaidByRef` / `failPaymentByRef` only; never call `processConfirmed*` from a route, never
  revive a payable. Money that can't be honoured is refunded in full.
- Never delete a payable with an open checkout without `abandonCheckout` (paid → confirm).
- The reconciliation endpoint (`/api/reconcile`) is the safety net for stuck payments — it must be protected by `RECONCILIATION_SECRET` (or `CRON_SECRET` for the Vercel cron); 503 when neither is set.
