-- One plan plus Custom (founder decision 2026-11-27), replacing Starter / Pro / Business
-- (6% / 3% / 1.5%) written by 20261120120000_restore_starter_pro_business.
--
--   STARTER   "Not subscribed"  EUR 0   — signup default; cannot take payments (plan-gate)
--   PRO       "Sunbnb"          EUR 29 / month + EUR 0.49 per sale, no site limit
--   BUSINESS  "Custom"          quote-only, admin-assigned; terms on account-level rows
--
-- The per-sale fee is a FIXED platform ServiceFee row (EUR 0.49) on every commissioned code,
-- charged once per payment (`serviceFeeForPayment`). Mirrors src/pricing-tiers.ts and
-- prisma/seed-subscriptions.ts.
--
-- Class: EXPAND-SAFE DATA MOVE. No DDL. Idempotent (guarded UPDATEs, INSERT ... WHERE NOT
-- EXISTS); a fresh DB is a no-op apart from the plan rows that exist.
--
-- Existing partners keep taking payments: every partner on STARTER without a Stripe
-- subscription, and every partner without a subscription row, is moved onto PRO with no Stripe
-- subscription (complimentary). An admin can take them off it later. New partners sign up on
-- STARTER and subscribe.
--
-- NOT done here: Stripe product / price ids (per environment, set on the PRO row out of band);
-- negotiated site- / account-level ServiceFee rows.

-- 1. Plan rows.
UPDATE "SubscriptionPlan" SET "name" = 'Not subscribed', "monthly_price" = 0, "max_sites" = 999,
  "max_hamacas_per_site" = NULL, "monthly_commission_cap_per_site" = NULL, "updatedAt" = NOW()
WHERE "tier" = 'STARTER'
  AND ("name" <> 'Not subscribed' OR "monthly_price" <> 0 OR "max_sites" <> 999
       OR "max_hamacas_per_site" IS NOT NULL OR "monthly_commission_cap_per_site" IS NOT NULL);

UPDATE "SubscriptionPlan" SET "name" = 'Sunbnb', "monthly_price" = 29, "max_sites" = 999,
  "max_hamacas_per_site" = NULL, "monthly_commission_cap_per_site" = NULL, "updatedAt" = NOW()
WHERE "tier" = 'PRO'
  AND ("name" <> 'Sunbnb' OR "monthly_price" <> 29 OR "max_sites" <> 999
       OR "max_hamacas_per_site" IS NOT NULL OR "monthly_commission_cap_per_site" IS NOT NULL);

UPDATE "SubscriptionPlan" SET "name" = 'Custom', "monthly_price" = 0, "max_sites" = 999,
  "max_hamacas_per_site" = NULL, "monthly_commission_cap_per_site" = NULL, "updatedAt" = NOW()
WHERE "tier" = 'BUSINESS'
  AND ("name" <> 'Custom' OR "monthly_price" <> 0 OR "max_sites" <> 999
       OR "max_hamacas_per_site" IS NOT NULL OR "monthly_commission_cap_per_site" IS NOT NULL);

-- 2. Platform per-sale fee rows (settings-level, tier-specific): fixed EUR 0.49.
WITH codes(service_code) AS (
  VALUES ('sunbed-rental'), ('food-and-beverage'), ('equipment-rental'), ('no-show-deposit')
), tiers(tier) AS (
  VALUES ('STARTER'::"SubscriptionTier"), ('PRO'::"SubscriptionTier"), ('BUSINESS'::"SubscriptionTier")
)
UPDATE "ServiceFee" f SET "charge_type" = 'fixed', "fee_amount" = 0.49, "percentage" = NULL,
  "updatedAt" = NOW()
FROM codes c CROSS JOIN tiers t
WHERE f."site_id" IS NULL AND f."account_id" IS NULL
  AND f."subscription_tier" = t.tier AND f."service_code" = c.service_code
  AND (f."charge_type" <> 'fixed' OR f."fee_amount" IS DISTINCT FROM 0.49 OR f."percentage" IS NOT NULL);

WITH codes(service_code) AS (
  VALUES ('sunbed-rental'), ('food-and-beverage'), ('equipment-rental'), ('no-show-deposit')
), tiers(tier) AS (
  VALUES ('STARTER'::"SubscriptionTier"), ('PRO'::"SubscriptionTier"), ('BUSINESS'::"SubscriptionTier")
)
INSERT INTO "ServiceFee" ("id", "settings_id", "subscription_tier", "charge_type", "fee_amount",
  "service_code", "createdAt", "updatedAt")
SELECT 'spb_' || md5(st."id" || ':' || t.tier::text || ':' || c.service_code), st."id", t.tier,
  'fixed', 0.49, c.service_code, NOW(), NOW()
FROM "Settings" st CROSS JOIN codes c CROSS JOIN tiers t
WHERE EXISTS (SELECT 1 FROM "SubscriptionPlan" p WHERE p."tier" = t.tier)
  AND NOT EXISTS (
    SELECT 1 FROM "ServiceFee" f
    WHERE f."settings_id" = st."id" AND f."site_id" IS NULL AND f."account_id" IS NULL
      AND f."subscription_tier" = t.tier AND f."service_code" = c.service_code
  );

-- 3. Existing partners onto the plan, complimentary (no Stripe subscription).
UPDATE "Subscription" s SET "plan_id" = pro."id", "status" = 'ACTIVE', "updatedAt" = NOW()
FROM "SubscriptionPlan" starter, "SubscriptionPlan" pro
WHERE starter."tier" = 'STARTER' AND pro."tier" = 'PRO'
  AND s."plan_id" = starter."id" AND s."stripe_subscription_id" IS NULL;

INSERT INTO "Subscription" ("id", "partner_account_id", "plan_id", "status", "createdAt", "updatedAt")
SELECT 'sub_' || md5(pa."user_id"), pa."user_id", pro."id", 'ACTIVE', NOW(), NOW()
FROM "PartnerAccount" pa CROSS JOIN "SubscriptionPlan" pro
WHERE pro."tier" = 'PRO'
  AND NOT EXISTS (SELECT 1 FROM "Subscription" s WHERE s."partner_account_id" = pa."user_id");
