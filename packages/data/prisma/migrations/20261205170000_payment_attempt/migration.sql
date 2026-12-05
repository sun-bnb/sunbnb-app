-- CreateTable
CREATE TABLE "payment_attempt" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "ref" TEXT,
    "kind" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "entity_ids" TEXT[],
    "site_id" TEXT,
    "restaurant_id" TEXT,
    "partner_account_id" TEXT,
    "amount" DOUBLE PRECISION NOT NULL,
    "guest_service_fee" DOUBLE PRECISION,
    "guest_email" TEXT,
    "collect" BOOLEAN NOT NULL DEFAULT false,
    "checkout_url" TEXT,
    "status" TEXT NOT NULL,
    "active_key" TEXT,
    "refunded_at" TIMESTAMP(3),
    "fee_settled_at" TIMESTAMP(3),
    "refund_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempt_ref_key" ON "payment_attempt"("ref");

-- CreateIndex
CREATE UNIQUE INDEX "payment_attempt_active_key_key" ON "payment_attempt"("active_key");

-- CreateIndex
CREATE INDEX "payment_attempt_status_updated_at_idx" ON "payment_attempt"("status", "updated_at");

-- CreateIndex
CREATE INDEX "payment_attempt_kind_entity_id_idx" ON "payment_attempt"("kind", "entity_id");

