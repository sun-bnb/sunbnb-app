---
id: 035-guest-service-fee
title: Guest-paid €0.49 Sunbnb service fee on top of the venue's price
status: active
created: 2026-12-05
updated: 2026-12-05
worktree: null
---

## Goal

Make the €0.49 per-sale fee a **Sunbnb service fee paid by the guest**, never a commission billed
to the venue, so the new pricing copy ("€29 / month · No fee on your sales · Guests pay a €0.49
service fee when they pay through Sunbnb. Never charged to you.") is literally true in the
product, on receipts and in the books.

Founder decisions (2026-12-05):

- **The fee is always the guest's.** The guest's receipt shows a separate "Sunbnb service fee
  €0.49" line, invoiced by Sunbnb to the guest (B2C). The venue gets **no** Sunbnb commission
  invoice for it.
- **One model, no modes.** The guest always pays the venue's price + €0.49. The venue's price is
  the only stored price (venue €10 → guest €10.49; venue €9.51 → guest €10.00).
- **"Enter the final price" is only an input helper**, not a setting or an absorption mode (founder
  2026-12-05). A venue that wants an exact guest total types it in that format, and the price
  field stores the venue price = final − €0.49. Nothing about the charge, invoice or fee differs.
  - Caveat to show in the helper: the fee is once per payment, so the exact total holds for a
    single-item payment. Two sunbeds at "€10 final" = 2 × €9.51 + €0.49 = €19.51.

- **Refundable.** A full refund returns everything the guest paid, the fee included. Sunbnb
  never leaves the venue short.
- Cash stays fee-free. Plan stays €29/month (tier PRO), with the fee once per payment
  (`serviceFeeForPayment`, unchanged rule).

This **reverses** the agent-model rule "never add the fee to the consumer total; PLATFORM invoice
is B2B to the partner" (`.claude/rules/payments.md`, `packages/data/CLAUDE.md`, wiki
`subsystems/payments.md`). Those docs change in the final phase, together with the code.

## Resume here

- **Next action:** before pushing `main`, run `cd packages/data && npm run migrate:test` (push only
  when the founder asks). The browser check of a paid booking is now the demo sunbed spec of
  [[track:036-payment-reliability-e2e]] (P0), which asserts PARTNER + GUEST invoices and the refund.
- **State 2026-12-05:** P1–P6 are implemented and **committed** on `main` (five commits: data,
  user, partner, mobile, marketing, plus docs). Not pushed. Verified:
  - tsc and lint (0 errors) in all six workspaces
  - unit tests: data 1274, user 1002, partner 3405, admin 231, marketing 284
  - `packages/data` integration 779
  - `migrate:check` clean.

  Not yet verified in a browser.
- **Before pushing `main`:** `cd packages/data && npm run migrate:test`. Three new migrations,
  all additive:
  - `20261205132913_guest_service_fee`
  - `20261205150000_invoice_recipient_type`
  - `20261205160000_assistant_invoice_recipient_type`

  The last one was edited after its first local apply. Its checksum was patched on local and
  `sunbnb_test`, and the view recreated by hand there. A fresh replay of all migrations is clean.
- **Before production:**
  - a tax adviser confirms D1 (B2C fee invoice, VAT, Verifactu); only `guestFeeInvoiceModel` and
    the series choice in `issuePlatformInvoices` change
  - a legal review of `apps/partner/app/legal/merchant-agreement/page.tsx:57` ("does not act
    as … agent … for tax purposes"), since the venue's account now collects Sunbnb's fee.
- **Context needed:** `packages/data/EXPORTS.md` § "Guest-paid service fee (track 035)",
  `.claude/rules/payments.md`, wiki `subsystems/payments.md` § Guest service fee.

## Roadmap

- ✅ **P0, decisions** (2026-12-05; D1 on a working assumption). This is the architecture pass (`.claude/rules/architecture.md`):
  the change crosses user/partner/admin/mobile and the payment core.
- ✅ **P1, data and pure pricing (expand), done 2026-12-05.** Migration
  `20261205132913_guest_service_fee` (four nullable `guest_service_fee` columns: Reservation,
  Order, RentalBooking (group's lowest-id booking only), `table_tab`), applied to local and
  `sunbnb_test`. **Not yet applied to the Neon test DB:** run `npm run migrate:test` before pushing
  `main`. Pure `@repo/data/guest-fee` (`guestTotal`, `venuePriceFromFinal`, `finalPriceFromVenue`)
  plus unit tests. Rule for P2/P3: `guestServiceFee IS NULL` = a legacy payable, invoiced the old
  way; non-null = guest-fee payable. This is the expand/contract seam, so in-flight payments
  confirm correctly across the deploy. The guest fee = the existing resolved commission
  (cascade + waiver + cap), so a waived fee charges the guest nothing extra. Original plan:
  - No mode column: prices are stored as today (venue price).
  - Snapshot the charged guest fee on each payable (Reservation, Order, RentalBooking group,
    TableTab, table deposit), nullable, so invoices and refunds read what was charged, never a
    recomputation.
  - Pure, client-safe helpers in `@repo/data` (no Prisma import; see memory
    `project-repo-data-client-safe-exports`):
    - `guestTotal(venueTotal, fee)`
    - `venuePriceFromFinal(final, fee)`, for the price-entry helper.
  - Guard: the helper refuses a final price ≤ the fee.
  - Migration per `.claude/rules/migrations.md`: `migrate:local` → integration → `migrate:test`
    before pushing `main`.
- ✅ **P2, invoicing (done 2026-12-05: `issuePlatformInvoices`, `guestFeeInvoiceModel`, `Invoice.recipientType`).**
  - The PARTNER invoice = the venue's prices (unchanged lines), gross, venue VAT.
  - The fee becomes a **B2C Sunbnb invoice to the guest**:
    - VAT at the rate D1 settles, not reverse charge
    - a simplified invoice (Verifactu F2) per D1, probably its own series
    - recipient = the guest, not `commissionRecipientFields(partner)`
  - No B2B fee invoice to the venue. Stripe pass-through per D5.
  - Parity: the charged fee === the invoiced fee. Extend `payment.commission-parity.integration.test.ts`
    and `payment.commission-cap-parity.integration.test.ts`. Keep `commission-cap.ts` behaviour
    consistent (D6).
- ✅ **P3, charge points (done 2026-12-05: `@repo/data/guest-charge`, every rail incl. card at the venue and the user-app Mollie routes).** The provider charges `guestTotal`, with application fee = `fee`
  (+ pass-through):
  - Mollie `applicationFee`
  - Stripe `application_fee_amount`
  - Viva online `isvAmount`
  - Viva terminal and Tap to Pay (card at the venue, per D3)
  - demo rail
  - `calculateTabTotal`, rentals, orders, table deposit, no-show deposit

  The amount is always read from the DB (`.claude/rules/payments.md`).
- ✅ **P4, refunds (done 2026-12-05: `@repo/data/guest-fee-refund`, `stripe/billing-credit`).**
  - A full refund returns `guestTotal`, fee included.
  - Stripe reverses the fee automatically; refunds currently pass `refund_application_fee: true`
    (pro rata), so set the fee refund explicitly per D4.
  - Viva reverses the ISV fee itself.
  - **Mollie can't reverse application fees.** Sunbnb returns €0.49 to the venue as a Stripe
    Billing customer-balance credit against the €29 subscription, idempotent per refund.
  - A credit note on the guest's B2C fee invoice.
  - `reverseCappedCommission` stays consistent.
- ✅ **P5, UI (done 2026-12-05; backlog below).**
  - Partner, every price field (`/ui partner`):
    - a live preview: *"Guests pay €10.49 (€10 + €0.49 Sunbnb service fee)"*
    - a "your price / guest's final price" input format switch that converts on entry (enter
      €10 final → stores €9.51). It's an input aid only; nothing is persisted about the format
      except perhaps a remembered UI preference.
  - User app: **the total incl. fee wherever a price shows** (map, picker, summary). EU
    drip-pricing ban: no fee revealed only at checkout. The fee is broken out at checkout, on the
    receipt and in the confirmation email.
  - Mobile/staff collect: show the guest total.
- ✅ **P6, reporting, copy, docs (done 2026-12-05).**
  - The partner accounting page, analytics and payout reconciliation:
    guestTotal − fee − PSP fee = payout.
  - Assistant `inspect/money.ts`.
  - Admin fees view.
  - Copy (EN/ES/FI):
    - Partner landing `Landing.plans`: subtitle *"One plan with everything in it. No Sunbnb fee
      on your sales, nothing on cash."*
    - The plan card replaces the "+ €0.49 per sale" row (`plan-card-lines.ts` `price`/`priceNote`)
      with *"No fee on your sales"* and the note *"Guests pay a €0.49 service fee when they pay
      through Sunbnb. Never charged to you."*
    - `Landing.money.listed` / `commission`: rewrite.
    - Marketing FAQ *"Do my guests pay extra?"* (adjust "online or at the beach" per D3) and
      *"Why are Sunbnb bookings safer for me?"*.
    - `costA`, `paidA`, `pj_keep`, `lib/projection.ts`, agent fact sheet, system prompt, eval
      scenarios.
  - Reverse the rule in `payments.md`, `architecture.md` (fee cascade bullet),
    `packages/data/CLAUDE.md`, root `CLAUDE.md` (agent model), wiki `subsystems/payments.md`
    (`/context-loop:update-knowledge`, `/context-loop:wiki ingest`).
  - User-facing copy gate before promote (`.claude/rules/deploys.md`).

- ⬜ **Backlog (small):**
  - The final-price helper is on the site sunbed price and the inventory form only; parcel/row
    overrides, products and rentals don't have it.
  - The dine-in order cart shows the subtotal only; the fee appears from the tab totals block on,
    before pay.
  - Map/list cards show the venue price without a "+ service fee" hint.
  - The PDF receipt and the data emails are English-only (apps translate the line by
    `kind === 'guest-fee'`).
  - The receipt's AEAT QR is the PARTNER invoice's, so it doesn't equal "Total paid".
  - `packages/data/CLAUDE.md` is 14.6 KB, over its soft budget.

## Log

- **2026-12-05:** Track opened after a founder discussion of the new pricing copy.
  - Established:
    - Today the guest pays the listed price and €0.49 comes out of it (Mollie `applicationFee`),
      so the venue nets €9.51.
    - The venue's PARTNER invoice is booked gross (VAT on €10), and the venue gets a B2B PLATFORM
      invoice for €0.49.
    - So "never charged to you" is false today, even though the money flow is the same.
    - No "who pays the fee" setting exists in the schema or code.
  - Founder chose: the fee is always guest-paid on top of the venue's price, and it's
    refundable.
  - An "Absorb" mode was proposed and dropped. The founder clarified that entering an exact
    final price is just an input-format helper (the venue sets a lower venue price), not a
    separate fee model.
  - The copy-only change was deferred into P6 so the page never claims what the product doesn't
    do.

- **2026-12-05 (P1):** Added the guest-fee helper module and the `guest_service_fee` snapshot
  columns. Nothing reads or writes the columns yet, so behaviour is unchanged.

- **2026-12-05 (P2–P6):** The founder answered D3–D6 and asked to finish the track independently.
  - Implemented by agents: data-dev (core, receipts/emails, assistant view), user-dev,
    partner-dev ×2; mobile, marketing, rules and wiki by the orchestrator.
  - Deviations, all accepted:
    - `Invoice.recipient_type` was added, so GUEST fee invoices don't count as venue commission.
    - Stripe Checkout shows a separate fee line item.
    - The assistant view column is named `bill_to`, because the sandbox denies `recipient*`
      column names.
    - The cap ledger is reversed on a full Mollie refund of a guest-fee payable.
  - The platform-operated Mollie own-account fallback drops the application fee. That's correct:
    Sunbnb is the account holder there, so the fee still lands with Sunbnb.

- **2026-12-05 (later):** The payment-system exploration for track 036 found that the demo sunbed
  payment (`pay.initiate` demo branch, `reservation-machine-apply.ts`) left `guestServiceFee` NULL,
  so demo bookings were invoiced as legacy. Fixed: it snapshots the fee, and `clearPaymentRef`
  clears the snapshot with the ref. Founder confirmed there are no partial refunds. Committed.

## Open decisions

Answered by the founder 2026-12-05, who then said to finish the track independently:

- **D1, tax/legal: NOT answered. Working assumption, implemented; have an adviser confirm before
  production.**
  - The fee is a B2C supply by Sunbnb (the PLATFORM issuer) to the guest. It's collected through
    the venue's own provider account as the application fee.
  - It's invoiced on the existing PLATFORM series with no recipient company (a simplified
    invoice).
  - VAT is the platform VAT rate (`computeVatAndBaseAmounts(fee, platformVatRate)`), never
    reverse charge.
  - If the adviser says otherwise (OSS rate, an F2 series, the venue as Sunbnb's collection
    agent), only the PLATFORM-invoice builder changes.
- ~~D2, toggle level~~: dropped. There's no mode; the final-price entry is a UI helper.
- **D3: the fee applies at the venue too.** Card at the venue (Viva terminal, Tap to Pay) charges
  price + fee. Founder: "it's not a card charge but a platform service charge." Cash stays
  fee-free. The FAQ keeps "online or at the beach".
- **D4: the fee is refundable.** Every refund in the product is a full refund, so the guest gets
  back everything they paid, fee included. There are no partial refunds and none are planned.
- **D5: the Stripe processing pass-through stays billed to the venue.** It's on a PLATFORM B2B
  invoice to the venue carrying ONLY the VAT-exempt `payment-processing` line, never the €0.49.
- **D6: no price changes.** Existing venues keep their stored prices, and the new model applies
  to everyone on deploy (guest €10 → €10.49). No migration of prices, no per-venue opt-in.
- **Custom (BUSINESS) percentage fees, the commission cap and the launch-offer waiver:** the guest
  fee = whatever the existing resolution yields (cascade → waiver → cap). A percentage fee is
  added on top for the guest; a waived or capped-out fee = no guest fee.

**Data semantics (P2/P3 contract):**
- `paymentAmount` stays the VENUE amount, so partner revenue analytics are unchanged.
- `guestServiceFee` is the fee charged on top. The provider charges `paymentAmount +
  guestServiceFee` (`guestTotal`), and the application fee = `guestServiceFee` (+ Stripe
  pass-through).
- `guestServiceFee IS NULL` = a legacy payable, charged and invoiced the old way.

## Links

- [[track:034-pricing-catalogue]]: the previous pricing model (superseded by the 2026-11-27 single plan, commit `04791cde`)
- [[track:028-multi-provider-payments]]: provider rails and application-fee mechanics
- [[track:026-verifactu]]: invoice series / F2 simplified invoices
- [[subsystem:payments]]: `.claude/wiki/subsystems/payments.md`
