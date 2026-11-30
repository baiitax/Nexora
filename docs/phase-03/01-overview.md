# Phase 03 — SaaS Control Plane: Overview

**Date:** 2026-11-29
**Migration:** `supabase/migrations/063_saas_control_plane.sql` (additive, scratch-verified)
**Exit gate:** human review — see [`15-exit-gate-report.md`](./15-exit-gate-report.md)

Phase 03 adds a commercial control plane to NEXORA **without moving money**:
plans, prices, entitlements, subscriptions, usage metering, trials, and a
platform-admin surface. Every enforcement decision is server-side, default-deny,
and flows through one resolver (`src/lib/saas/entitlements/resolve.ts`).

## What ships

| Layer | Where |
|---|---|
| DB schema (14 tables, RPCs, RLS) | `063_saas_control_plane.sql` |
| Entitlement catalogue + resolver | `src/lib/saas/entitlements/` |
| Limit/capacity checks + monthly meters | `src/lib/saas/entitlements/limits.ts` |
| Usage metering (events, counters, adjustments) | `src/lib/saas/usage/` |
| Lifecycle (status machine, change requests, trials) | `src/lib/saas/lifecycle/` |
| Enforcement helpers | `src/lib/saas/enforce.ts`, `src/lib/saas/engine-outbound.ts`, `src/lib/saas/ai-credits.ts` |
| Platform admin API + UI | `src/app/api/admin/*`, `src/app/(dashboard)/admin/*` |
| Org-facing Billing tab | `src/components/settings/billing-panel.tsx` (`?tab=billing`) |
| Pre-flight check endpoint | `src/app/api/saas/check/route.ts` |
| Acceptance harness | `supabase/ci/verify-phase03.mjs` (57/57) |

## Non-goals (explicit)

- No payment gateways, checkout, invoicing, dunning, tax — **Phase 04 owns money movement**.
- No invented commercial policy: seeded plans are `is_fixture = true` placeholders with zero-amount prices.
- No production migration execution, env changes, or deploys in Phase 03.
- No backfill of subscriptions onto existing orgs (a commercial decision — see the exit gate).
- No PII or message content in usage events or metadata.

## Default-deny doctrine

1. Active/trialing subscription → plan entitlements apply.
2. Active `entitlement_overrides` (not revoked, not expired) win over plan values.
3. No resolvable subscription → **deny** (limits 0, capabilities off).
4. Unknown key → deny + log.
5. Inbound WhatsApp webhook ingestion is never gated by allowance exhaustion.

## Document index

| # | File | Contents |
|---|---|---|
| 02 | architecture.md | Layers, data flow, trust boundaries |
| 03 | data-model.md | Every table in migration 063 |
| 04 | entitlement-catalogue.md | Keys, fixture plans, override semantics |
| 05 | enforcement-points.md | The gate map: every wired enforcement point |
| 06 | usage-metering.md | Events, counters, idempotency, adjustments |
| 07 | lifecycle-and-trials.md | Subscription states, change requests, trials |
| 08 | security-rls.md | RLS matrix + service-role doctrine |
| 09 | migration-and-rollback.md | Apply order, scratch verification, rollback |
| 10 | ops-runbook.md | Day-2 operations |
| 11 | validation-report.md | What was run, results, caveats |
| 12 | open-commercial-decisions.md | Fixtures, backfill, credit policy, pricing |
| 13 | limitations-and-followups.md | Known gaps and their fixes |
| 14 | rls-acceptance-matrix.md | Acceptance criteria per table/operation |
| 15 | exit-gate-report.md | **The gate** — stop here for human review |
