# Testing — Data Package (`packages/data`)

Pulled on demand; **not** auto-loaded. The always-loaded summary lives in
`packages/data/CLAUDE.md` § Testing.

---

## Testing

```bash
npm run test                  # unit tests — pure logic, no DB, no mocking
npm run test:integration      # integration tests — requires local sunbnb_test DB
npm run test:integration:setup  # run prisma migrate deploy against sunbnb_test
```

### Shared test DB — cross-session mutable state

The local `sunbnb_test` DB (Docker `sunbnb-postgres`) is ONE database shared by every session and
agent on the machine, and the integration suites TRUNCATE it between files. `fileParallelism:
false` serializes files within one run only — not across runs.

- **Serialize integration suites across agents** — one agent (or the orchestrator, afterwards) runs
  `test:integration`; parallel packets run unit tests only.
- **Non-deterministic FK violations / `deadlock detected` in files you didn't touch** → check for
  another live run before blaming infra or your diff:
  `docker exec sunbnb-postgres psql -U postgres -c "SELECT datname, state, query FROM pg_stat_activity WHERE datname = 'sunbnb_test';"`.
  Foreign connections = wait and re-run (only your file:
  `npx vitest run <file> --config vitest.integration.config.ts`). Don't restart the container,
  tune the Prisma pool, or "fix" a red test you never touched (`git diff --stat <path>` first).
- **Never `git stash`** for a baseline in a shared working tree — a concurrent session's changes get
  swept into (or lost from) your stash. Use `git show HEAD:<path>` / `git diff HEAD -- <path>`.

### Scale benchmark harness (track 020)

```bash
docker exec sunbnb-postgres psql -U postgres -c "CREATE DATABASE sunbnb_scale;"
npm run scale:setup    # migrate deploy → sunbnb_scale
npm run scale:seed     # deterministic fixture (flags: --parcels --seats --control-sites
                       #   --control-seats --history-months --history-per-month)
npm run scale:bench    # EXPLAIN ANALYZE the app's real query shapes (--json, --plans)
npm run scale:reset    # drop fixture data, keep the schema
```

A **separate `sunbnb_scale` DB** — never `sunbnb_test`, which the integration suites TRUNCATE
between files. `seed-scale-fixture.ts` truncates before seeding, so its target guard
(`scripts/scale-fixture-guard.ts`, unit-tested) refuses any non-local host and any database
off the allowlist **even with `--force`**. Measured baselines and the rejected-index record
live in `.claude/tracks/020-scale-baseline.md`.

Volume is not optional: Postgres prefers a sequential scan on a small table regardless of
indexes, so an index change is unobservable on a near-empty DB.

- **Unit tests** (`src/*.test.ts`):
  - `payment.test.ts` (round, VAT, fee cascade, fee calculation)
  - `rate-limit.test.ts`
  - `reservation-status.test.ts`
  - `reservation-machine.test.ts` (37 — deriveState kind/pay/occ mapping, allowed + must-reject cells,
    table properties incl. deletes-confined-to-zero-money, partition math)
  - `reservation-machine-guard.test.ts` (single-writer ratchet)
  - `device-code.test.ts` (14 — HW code alphabet/generation/normalisation, incl. the mint↔lookup round
    trip and unbiased byte mapping)
  - `preferences.test.ts` (45 — registry/env/DB/default resolution, and the property that matters: an
    out-of-range or unparseable value NEVER reaches a consumer, it falls through to the shipped
    default; plus cache TTL + write invalidation, enum parsing by wire id with case/separator folding,
    and the power-mode↔poll-interval coupling: an interval the active mode cannot keep is REFUSED with
    the mode named, the same interval is accepted once a mode that can keep it is active, a mode
    change re-fits the stored interval, a mode RESET re-fits too, and the admin row reports what a
    device would get rather than what is stored)
  - `device-power.test.ts` (16 — the measured bands, that they overlap and leave no gap, clamping to
    floor/ceiling/boundaries, and both fail-safe directions: an unrecognised mode resolves to
    `deep_sleep` and a non-numeric interval to the CHEAP end of the band, because a wrong fast value
    costs the battery in days)
  - `scripts/scale-fixture-guard.test.ts` (17 — destructive-write target guard for the track-020 scale
    harness: refuses `sunbnb_test`, the dev DB, and every remote host, each asserted to survive
    `--force`)
  - `unit-address.test.ts` (40 — unit address derivation + `parseUnitAddress` round trip/rejection:
    placed-seats-only (a pool extra must not relocate the unit), absent status = placed, declines
    rather than guesses when a unit's seats disagree about parcel or row, and one ordinal can never be
    claimed twice in a row. Both defects were injected back into the source to confirm the tests catch
    them — 2 failures each, no collateral)
- **Integration tests** (`src/*.integration.test.ts`):
  - `payment-attempt.integration.test.ts` (51 — track 036 M1/M3: the atomic claim (5 concurrent → 1
    wins), stale-claim take-over, dead-attempt supersede per payable kind, `closeAttemptByRef`
    never downgrades `paid`, concurrent `createOnlineCheckout` / Mollie reservation / rental group →
    ONE provider payment and the same checkout for both, confirmed → `paid`, stale-ref `pay.fail`
    rejected, Viva terminal write-ahead read from inside `createSale`). `payment-crash.integration.test.ts`
    holds the injected-fault F7/F8 cases (F19 still `it.todo`)
  - `payment.integration.test.ts` (18 tests — processConfirmedReservation/Order, invoice creation,
    idempotency, hash chain, VAT, fees)
  - `tab-payment.integration.test.ts` (29 tests — openTableId guard, calculateTabTotal, group
    invoicing, idempotency both directions, cash settle PARTNER-only receipt, kitchen-state
    preservation, void exclusion, standalone-restaurant block: null-siteId tabs, account/settings-tier
    fees, partner-anchored invoicing)
  - `analytics.integration.test.ts` (incl. 5 tab-order paid-ness tests)
  - `till.integration.test.ts` (79 tests — two-bucket window math, day-boundary inclusivity,
    closeEmployeeTill sweep + carry-over snapshot, void handling)
  - `fee-context.integration.test.ts` (19 tests — loadFeeContext three-tier cascade +
    loadRestaurantFeeContext: empty site tier, account-tier override, bootstrap)
  - `password-reset.integration.test.ts` (15 tests — token lifecycle, rate limiting, expiry, password
    strength)
  - `reservation-machine-apply.integration.test.ts` (20 —
    settle/unreserve/split/undo-depart/GC/collect executors: till partition, money-rows-kept, I2
    end-to-end, I4 defense, paid-race abandon)
  - `credit-note.integration.test.ts` (6 — negative twin, chain link, capped partials, series
    independence)
  - `unit-address.integration.test.ts` (11 — `recomputeSeatLabels` as address writer, checked against
    a RAW-SQL oracle that derives the address the pre-column way: idempotency, no seq ever moves,
    pool-only unit stays unaddressed, address follows a genuine row change, is surrendered when the
    unit stops standing anywhere, is held rather than clobbered mid-rearrange, and the unique
    constraint refusing a second unit on one spot while allowing the same address at another site)
  - `reservations.integration.test.ts` (29 — `reserveWithConflictGuard` /
    `moveReservationWithConflictGuard` / rental guard: the concurrency race via `Promise.all`, status
    and op-status filtering, date/item overlap, self-exclusion on move, and the **stay-over release
    rule on the VENUE's clock**. The venue half is the 2026-09-12 regression cover: two sites at
    UTC+14 and UTC-11, which are never on the same civil date, so whatever hour the suite runs at one
    of them disagrees with the server's day — a departed same-day booking must free its bed in BOTH,
    and a multiday one departed on day 1 must still block in the venue that is a day ahead. Restoring
    the old server-clock line turns three of them red, checked. The other stay-over tests were
    anchored to the runner's midnight and were rewritten to the venue's)
  - `device-power.integration.test.ts` (5 — the `device_power_policy_pair_chk` constraint: a complete
    pair and a fully-null pair persist, a half-set INSERT is refused in both directions, an UPDATE
    that strips one half is refused while clearing both is allowed, and an out-of-band interval is
    deliberately NOT policed — bands are code policy, so constraining them would make a band change a
    migration)
  - `device-guard.integration.test.ts` (8 — `devicesBlockingSeatRemoval`: refuses to delete a unit's
    last placed seat while a device is assigned to it, allows it while a sibling survives, still
    refuses when only a `pool` spare would be left, and ignores devices at the same address on another
    site or in a different ROW of the same parcel. Two defects — dropping the row from the device
    match, and counting spares as survivors — were injected to confirm the tests catch them)
- **Config**: `vitest.config.ts` (unit, excludes `*.integration.test.ts`), `vitest.integration.config.ts` (integration, `fileParallelism: false` for shared DB)
- **Test helpers**: `src/test/setup.ts` (DB connection, `cleanDatabase()` via TRUNCATE CASCADE), `src/test/fixtures.ts` (factory functions for all models)

