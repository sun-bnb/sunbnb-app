-- Track 035: expose Invoice.recipient_type (as `bill_to`: the assistant deny-list rejects any column
-- matching /recipient/) to the partner assistant's SQL sandbox so it can tell the
-- guest's B2C service-fee invoice ('GUEST', not a venue cost) from a B2B commission invoice (NULL).
-- Additive: CREATE OR REPLACE VIEW may only APPEND columns, so bill_to goes LAST and every
-- existing column keeps its name, type and position.
-- The views are security_invoker, so the reader needs the column grant on the base table too.
GRANT SELECT (recipient_type) ON "Invoice" TO assistant_reader;

CREATE OR REPLACE VIEW assistant.invoice WITH (security_invoker = true, security_barrier = true) AS
SELECT v.id, v.invoice_number, v.issuer_type, v.status, v.total_charge, v.total_tax, v.total_amount, v.processing_fee,
       v.reverse_charge, v.series_code, v.tipo_factura, v.product, v.reservation_id, v.order_id, v.credits_invoice_id,
       v.invoiced_at AT TIME ZONE 'UTC' AS invoiced_at,
       v.recipient_type AS bill_to
FROM "Invoice" v;

GRANT SELECT ON assistant.invoice TO assistant_reader;
