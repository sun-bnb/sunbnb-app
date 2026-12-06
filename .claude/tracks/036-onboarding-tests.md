---
parent: 036-payment-reliability-e2e
title: Payment-provider onboarding tests — plan
created: 2026-12-06
---

# Payment-provider onboarding tests (plan, not started)

Founder decision 2026-12-06: test our side of the contract; browser tests only for pages we own;
one nightly API check per provider sandbox; **no automation of Mollie's or Stripe's hosted
screens**. Starts after the payment rails (P1b / P1c) because it reuses the partner seed code.

## What needs onboarding

| Provider | Venue's steps | Code |
|---|---|---|
| Provider choice | Pick one provider; offered set depends on `PartnerAccount.country`; the effective provider (`Site.paymentProvider`) flips only when the selection is ready | `apps/partner/app/account/payments/{page,view,actions}.ts(x)`, `@repo/data` `payment-providers/availability.ts`, `syncEffectiveProvider` |
| Mollie | OAuth authorize → callback → tokens + profile → auto-bootstrap (enable methods) → readiness; disconnect; token refresh; client-link | `apps/partner/app/api/mollie/{authorize,callback,client-link,readiness-check,setup-test-merchant}`, `app/account/mollie/` |
| Stripe Connect | `startStripeOnboarding` → `submitStripeBusinessProfile` → `submitStripeBankAccount` → `acceptStripeTerms` → `refreshStripeStatus`; `account.updated` webhook; disconnect | `apps/partner/app/account/stripe/`, `app/api/stripe-connect/{account-session,webhook}`, `packages/data/src/stripe/connect.ts` |
| Viva | `connectViva` (creates the merchant once, never twice) → `refreshVivaStatus` → verified; disconnect | `apps/partner/app/account/viva/`, `packages/data/src/viva/accounts.ts` (stub + HTTP) |

Existing unit coverage (mocked provider): Stripe actions 20 + steps 11 + `connect.ts` 25, Viva 21,
Mollie actions 12 + routes 49, Stripe webhook 7, provider choice **3**.

## Layers

### L1 — state logic with a faked provider (Vitest, extend what exists)

- **Provider choice** (thin today): every country × provider from `availability.ts`; selected vs
  effective provider for each readiness state of each rail; switching provider while one is
  connected; a not-ready selection never flips `Site.paymentProvider`.
- **Stripe**: `snapshotFromAccount` for every status (`not_started` / `in_progress` /
  `pending_verification` / `restricted` / `complete`) and requirement list; each action's
  refusal paths (no country, no email, double start never creates twice).
- **Mollie**: callback with wrong / missing state, denied consent, token-exchange failure,
  bootstrap failure is non-fatal, `returnTo` is same-origin only.
- **Viva**: second `connectViva` never re-creates; every verification status maps correctly.
- Gate, for all three: an unfinished onboarding blocks paid bookings (`plan-gate` / readiness) and a
  finished one unlocks them — asserted through the user-app create route, not just the flag.

### L2 — webhook-driven transitions (Vitest integration, dev DB)

- Stripe `account.updated` fixtures (signed with the test secret) walk one account through
  requirements due → pending → enabled → restricted again; columns and effective provider follow.
  Replays and out-of-order events are no-ops.
- Mollie has no onboarding webhook: the equivalent is `readiness-check` + token refresh; cover an
  expired access token, a revoked refresh token (→ shown as disconnected, payments blocked).
- Viva: status polling (`refreshVivaStatus`) across the stub's statuses.

### L3 — browser tests of pages we own (Playwright, new project `onboarding`)

Runs in live mode against the dev servers; seeds a fresh `ce2e…` partner per test (NOT the
persistent rail partners). Provider calls go to: the Viva accounts stub; Stripe test mode; a
**fake Mollie authorization** (below).

- **Provider choice**: ES / FI / an unsupported country show the right options; picking a provider
  that is not ready leaves venues on the old one and says so; picking a ready one flips them.
- **Stripe**: start → the embedded onboarding component is mounted for the new account → status
  follows `account.updated`; resume after a reload; disconnect. **Expected red today**:
  `startStripeOnboarding` fails at Stripe ("Use Accounts v2 and set `losses_collector` to
  `stripe`") — commit the test red, then O5 (Stripe-managed risk, below) turns it green.
- **Mollie**: Connect button → authorize redirect carries the right `client_id`, scopes, `state`
  and `redirect_uri`; then the test calls the callback itself:
  - against a **fake authorization server** (a tiny local HTTP server the partner app is pointed
    at through an env override of the token + API base URLs — a small product seam, inert without
    the env var) for the full matrix: success, denied, bad state, exchange failure;
  - the persistent Mollie e2e partner (real tokens) covers status display, token refresh,
    readiness, disconnect → reconnect is NOT automated (needs the human consent screen).
- **Viva (stub)**: connect → pending → verified → venues switch; second click never re-creates;
  disconnect.
- After every test: `assertOnboardingSettled(partner)` — one provider selected, effective provider
  consistent with readiness on every site, no half-written provider columns.

### L4 — nightly API checks against the provider sandboxes (script, no browser)

`e2e/scripts/provider-contract-check.mjs`, on demand or scheduled; exits non-zero with the
provider's message:

- **Stripe**: create a connected account exactly as `createConnectedAccount` does, apply the
  test-value profile, bank account and terms, expect `charges_enabled`; delete the account. This
  is the check that would have caught today's refusal.
- **Mollie**: refresh the e2e partner's token, read profile + enabled methods + onboarding status,
  create and cancel a €0.01 test-mode payment with an application fee.
- **Viva**: skipped until the merchant account exists (stub only).

### L5 — manual

A short pre-release checklist (real Mollie consent with a second organisation; real Stripe
onboarding in the sandbox) in `e2e/README.md`. No production monitoring in this plan.

## Stripe: founder decision 2026-12-06 — Stripe-managed risk

Stripe refuses new connected accounts where the platform carries losses, so the platform moves to
**Stripe-managed risk**: Accounts v2 with `defaults.responsibilities.losses_collector: 'stripe'`
(`fees_collector: 'application'`, `dashboard: 'none'` — the shape `e2e/scripts/setup-provider-partners.mjs`
already creates and that reached `charges_enabled`). Consequences to implement in O5:

- `createConnectedAccount` (`packages/data/src/stripe/connect.ts`) creates through
  `stripe.v2.core.accounts.create`; `CONNECT_CONTROLLER` no longer claims
  `requirement_collection: 'application'` / `losses.payments: 'application'`.
- Stripe collects requirements and the terms: `acceptStripeTerms` cannot work (ToS on behalf is
  refused) and KYC fields are not writable after submission (`oauth_not_supported`). The own-form
  steps (profile, bank, terms) are replaced by Stripe's **embedded onboarding** component
  (`/api/stripe-connect/account-session` already issues sessions); prefilling at creation stays
  possible. Stripe's docs also require the notification-banner and account-management embedded
  components when there is no Stripe dashboard.
- Sandbox fact seen today: with a single owner Stripe's hosted flow asked for a signed
  beneficial-owner attestation — the embedded component handles this; our forms never could.
- Existing connected accounts (created v1, platform-liable) keep working; no migration of those.
- Tests: the L3 "own-form flow" becomes "start → embedded onboarding is mounted → status follows
  `account.updated`"; the embedded component's inside is Stripe's screen and is not automated. L4
  creates the account the new way.

## Phases

| Phase | Scope | Done when |
|---|---|---|
| O1 | L1 gaps + L2 | data + partner suites green |
| O2 | L4 script (Stripe + Mollie) | runs; Stripe check is red for the known reason |

_O2 status 2026-12-06: DONE. `e2e/scripts/provider-contract-check.mjs` (`npm run e2e:contract -w @repo/e2e`) mirrors the v2 Stripe-managed-risk creation, so the Stripe check is GREEN (O5's product change already landed); the old v1 shape is an INFO line (still refused). Mollie: token, profile, onboarding, methods, 1.00 EUR payment with applicationFee (a 0.01 amount was not tried). All pass; viva SKIP._
| O3 | L3 provider choice + Viva + Stripe forms (red) | project `onboarding` runs; reds are only the known Stripe one |
| O4 | L3 Mollie with the fake authorization seam | green |

_O3 + O4 status 2026-12-06: DONE (e2e side). `npm run e2e:onboarding` (own run mode `E2E_ONBOARDING=1`, see `e2e/README.md`): provider choice 6, Viva stub 3, Mollie 10 + 1 `fixme`, Stripe 3 (real test platform; new Stripe-managed flow, so no longer red). One product defect: `disconnectMollie` keeps `mollieTokenExpiresAt` (fixme)._
| O5 | Stripe-managed risk: v2 account creation + embedded onboarding replacing the own forms; L5 checklist | all green |

Subscription checkout (Stripe Billing) is out of scope here.
