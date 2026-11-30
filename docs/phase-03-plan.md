# Phase 03 — SaaS Control Plane: Implementation Plan

**Date:** 2026-11-29
**Scope mandate:** SaaS control plane (plans, prices, entitlements, subscriptions, usage, trials, platform admin) — no payments, no invented commercial policy. Phase 02: [`phase-02-implementation.md`](./phase-02-implementation.md)
**Architecture doc:** [`phase-03/02-architecture.md`](./phase-03/02-architecture.md) (written with Workstream 9)
**Exit gate:** human review — see [`phase-03/15-exit-gate-report.md`](./phase-03/15-exit-gate-report.md)

## Workstream 1 findings (verified 2026-11-29)

| Area | Finding | Consequence |
|---|---|---|
| Baseline | `tsc --noEmit` clean · `eslint` 0 errors (40 warnings) · `vitest` 162 files / 1,745 tests pass · `verify-phase02.mjs` 21/21 | Build green before Phase 03 work |
| Billing code | **Zero** subscription/plan/entitlement code anywhere (grep `-ri` over `src/`, `supabase/`, `messages/`) | Greenfield — no retrofit |
| Tenancy | `accounts` (uuid, `owner_user_id`); `profiles.account_id` (legacy mirror); `account_memberships` (061) is authoritative; `account_role_enum = owner\|admin\|agent\|viewer`; `is_account_member(account_id, min_role)` (SECURITY DEFINER) is the RLS workhorse | All new policies use `is_account_member` + role rank; commercial reads = `admin`+ |
| Migration slot | Last applied = `062_whatsapp_connections.sql`; next = `063` | Phase 03 = one new migration `063_saas_control_plane.sql` (additive only) |
| Service-role pattern | `secretsReader(db)` in `src/lib/whatsapp/connections.ts` — service-role client for credential/system reads, RLS-scoped client for member-visible reads | SaaS services follow the same split |
| Auth plumbing | `requireRole(min)` / `getCurrentAccount()` in `src/lib/auth/account.ts`; `/api/v1` keys via `requireApiKey` (`src/lib/auth/api-context.ts`) | Entitlement checks layer on top, server-side only |
| Settings IA | Grouped rail in `src/components/settings/settings-sections.ts` (`SECTION_META`, `?tab=` deep links) — pattern proven by `channels` in Phase 02 | New `billing` section joins the `workspace` group |
| Notifications | `notifications` table (027) supports `type CHECK (type IN ('conversation_assigned'))` — CHECK constraint blocks new types today | SaaS does **not** write notifications; usage/lifecycle emails are Phase 04 scope |
| Verification harness | `supabase/ci/verify-phase02.mjs` — embedded PG scratch applies all migrations then exercises semantics | `verify-phase03.mjs` replicates this (RLS, idempotency, concurrency) |
| Platform admin concept | **Does not exist.** Org roles (`owner/admin/…`) are not platform-wide | New `platform_admins` table, service-role-only writes, self-read for UI gating |
| Deploy | Production is untouched; no migration executed against any real DB in this phase | 063 ships as a file; verification is scratch-PG only |

## Default-deny doctrine

Every entitlement decision flows through `resolveEntitlements(accountId)`:

1. Active/trialing subscription → `plan_entitlements`.
2. Active `entitlement_overrides` (not revoked, not expired) **win** over plan values.
3. No resolvable subscription → **deny** (limits 0, capabilities off). Never allow by accident.
4. Unknown entitlement key → deny + log.
5. Inbound WhatsApp webhook ingestion is **never** gated by allowance exhaustion (explicit carve-out, tested).

## Work order (dependency order)

| # | Workstream | Deliverable |
|---|---|---|
| 2 | DB migration | `supabase/migrations/063_saas_control_plane.sql` — 14 tables, RLS, RPCs (`apply_usage_event`, `apply_usage_adjustment`, `transition_subscription`, `apply_change_request`, `is_platform_admin`), fixture seed (clearly-flagged `is_fixture` plans/prices; **no real commercial policy**) |
| 3 | Domain services | `src/lib/saas/entitlements/*` (catalogue + resolver), `src/lib/saas/usage/*` (meter, periods, adjustments, limit checks), `src/lib/saas/lifecycle/*` (status machine, history, change requests, trials) — unit-tested with mocked Supabase clients |
| 4 | Platform admin | `platform_admins` gate + admin API routes (`/api/admin/*`) + admin UI (`/admin` — overview, plans, subscriptions, trials, overrides, adjustments). Server-side gated; no service-key leakage to client |
| 5 | Org commercial pages | Settings rail gains **Billing** (`?tab=billing`): current plan, status, usage meters, change-request (upgrade/downgrade/cancel request), trial status. Read-only where payments would act — Phase 04 owns money movement |
| 6 | Module integrations | Server-side entitlement gates at: WhatsApp connections (`max`), invitations (seats), contacts (`max`), outbound send (`messages.outbound.monthly`), broadcasts (`broadcasts.monthly`), AI (`ai.credits.monthly` / `ai.enabled`), automations (`automations.active.max`), `/api/v1` (`api.calls.monthly` / `api.access`), flows (`flows.enabled`). Each: default-deny + structured log + meter event. **Inbound webhook path untouched** |
| 7 | Security / QA | RLS acceptance matrix (docs + SQL-level), concurrency tests (counter increments, idempotent replay), negative-path unit tests, `verify-phase03.mjs` scratch-PG acceptance (21-style checks) |
| 8 | Docs | `docs/phase-03/*.md` — 15 files incl. architecture, data model, RLS matrix, migration guide, rollback, ops runbook, limitations; plus `docs/phase-03-implementation.md` |
| 9 | Validation | Full `tsc`/`eslint`/`vitest`/`verify-phase03.mjs` run recorded in the validation report |
| 10 | Exit gate | Exit-gate report; **stop — no Phase 04** |

## Explicit non-goals (Phase 03)

- No payment gateways, no checkout, no invoicing, no dunning emails, no tax.
- No invented plan names/prices as *commercial truth* — seed rows are `is_fixture=true` placeholders (`fixture_*` keys, zero-amount USD prices), documented as fixtures to be replaced by an approved commercial catalog.
- No production migration execution, no env changes, no deploys.
- No backfill of subscriptions onto existing orgs (that is a commercial decision — flagged in the exit-gate report with the exact SQL/RPC an operator would run once approved).
- No PII or message-content in usage events/logs.

## Key risks & mitigations

| Risk | Mitigation |
|---|---|
| Counter drift under concurrent sends | Atomic `INSERT … ON CONFLICT … DO UPDATE … GREATEST(0, …)` inside `apply_usage_event` RPC; idempotency keys collapse duplicates |
| Entitlement checks on hot path | Resolver reads are one indexed query each; counters are PK lookups; no N+1 (batch resolve where list views need it) |
| Existing orgs lose access when enforcement deploys | Enforcement ships **off by default** behind per-gate code path + documented rollout (fixtures/backfill are an operator decision at the exit gate) |
| Over-permissive admin surface | Every `/api/admin/*` route calls `requirePlatformAdmin()`; UI hides, API denies |
