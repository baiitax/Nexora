# Phase 03 — SaaS Control Plane — Implementation Summary

**Status (2026-11-30):** implemented, scratch-verified, **not committed to any
environment**, awaiting the exit gate. Phase 04 not started.

## What this phase delivers

A complete commercial control plane that is default-deny, server-side, and
fully audited — plans/prices/entitlements, subscriptions + lifecycle,
usage metering with atomic counters, trials, a platform-admin console, an
org-facing Billing tab, and enforcement gates at every WhatsApp/AI/automation/
API send and creation entry point. No payments, no commercial policy invented:
all seeds are flagged fixtures.

## What changed (by area)

- **Schema** — `supabase/migrations/063_saas_control_plane.sql`: 14 tables,
  2 SECURITY DEFINER admin helpers (`is_platform_admin[_id]`), 7 lifecycle
  RPCs (`apply_usage_event`, `apply_usage_adjustment`, `transition_subscription`,
  `apply_change_request`, `reject_change_request`, `start_trial`,
  `sweep_expired_trials`), full RLS (read-only authenticated + pending-only
  change requests), fixture catalogue. Additive; no existing table altered.
- **Domain services** — `src/lib/saas/`: catalogue mirror, resolver
  (plan ⊕ overrides, default-deny), capacity/monthly decisions, metering
  client, lifecycle state machine, enforcement helpers, engine-send gate,
  AI credit composition. Unit tests throughout.
- **Platform admin** — `/api/admin/*` routes (requirePlatformAdmin) +
  `/admin` console (overview, plans, subscriptions, change requests, trials,
  overrides, adjustments, platform admins).
- **Org Billing** — Settings → Billing tab: plan/status/usage/trial,
  change-request buttons (no money moves).
- **Enforcement (W6)** — see [`phase-03/05-enforcement-points.md`](./phase-03/05-enforcement-points.md).
  Outbound WhatsApp (send-message core, Flows engine, Automations engine,
  broadcast legacy/resume/v1), inbound AI auto-reply (skip-on-deny), AI draft
  & playground (capability + credit meter), contacts (v1 server gate +
  UI pre-flights), invitations (seats), automations (active-slot on create/
  activate), every `/api/v1` route (api.access + api.calls.monthly), Flows
  (create + activate).
- **Pre-flight UX** — `/api/saas/check` (capacity/capability, indexed live
  counts) used by contact form, CSV import, broadcast wizard (Step 1b with a
  mid-send entitlement stop that leaves unsent recipients `pending`).
- **Docs** — `docs/phase-03/*.md` (15 files, index in `01-overview.md`) +
  this summary + plan `docs/phase-03-plan.md`.
- **Verification** — `supabase/ci/verify-phase03.mjs`: 57/57 acceptance
  checks on embedded scratch PG (RLS, concurrency, idempotency, transition
  legality). Re-run after all changes: still 57/57 (2026-11-30 00:25 UTC).

## What was explicitly NOT done

- No payment provider, no real prices (fixtures only), no invoicing, dunning,
  tax, refunds, proration.
- No backfill of subscriptions for existing orgs (default-deny; gate decision).
- Migration **never applied** to a real database; no env var changes; no deploys.
- Known gaps are filed, not hidden — see
  [`phase-03/13-limitations-and-followups.md`](./phase-03/13-limitations-and-followups.md)
  (browser-insert bypass L1, broadcast-campaign metering L2, resume metering
  L3, engine deny UX L4, connections.max without a creation path L11).
- Phase 04 (payments) **not started**; `provider`/`payment_status` columns
  are honest placeholders.

## How to verify

```bash
npx tsc --noEmit
npm run lint            # 0 errors; 3 pre-existing warnings on touched files
npm test                # 166 files / 1 774 tests pass
node supabase/ci/verify-phase03.mjs   # 57/57
```

(See `phase-03/11-validation-report.md` for the full record.)

## Exit gate

Stop here for human review: [`phase-03/15-exit-gate-report.md`](./phase-03/15-exit-gate-report.md).
