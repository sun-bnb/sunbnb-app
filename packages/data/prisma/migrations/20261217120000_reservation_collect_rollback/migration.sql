-- Staff card collect rollback marker (founder 2026-12-17). Expand-only: nullable, no default,
-- no backfill (NULL = legacy row: a failed collect still returns it to the unsettled walk-in).
ALTER TABLE "Reservation" ADD COLUMN "collect_rollback" JSONB;
