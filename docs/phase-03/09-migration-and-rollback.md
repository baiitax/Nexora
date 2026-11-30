# Phase 03 — Migration & Rollback

## Apply order

`063_saas_control_plane.sql` → deploy app.

The app fails **closed** without the migration: every gate calls the
service-role client and `resolveEntitlement`; missing tables/functions make
resolution throw, and every gate converts that to a 403
`entitlement_unresolvable`. Nothing silently allows.

The inverse order (app first, migration second) is safe too — the Phase-03
surfaces just deny until the migration lands. Either order works; migration
first is preferred because verification is deterministic.

## Safety properties of 063

- **Purely additive**: no `ALTER` on any existing table, no data rewrite, no
  backfill. Existing orgs hold **no** subscription after 063 (default-deny;
  see open decisions).
- **Seed data is fixtures**: `is_fixture = true`, zero-amount USD prices,
  `fixture_*` keys only.
- **Idempotent file**: `IF NOT EXISTS` everywhere + `ON CONFLICT … DO NOTHING`
  seeds; re-running is a no-op.
- **Verified in scratch**: `supabase/ci/verify-phase03.mjs` spins up
  embedded PostgreSQL, applies *all* migrations (001 → 063), then runs 57
  acceptance checks (RLS isolation, idempotency, concurrency, transition
  legality, fixture parity). **57/57 passing as of 2026-11-30.**

Experience report: scratch verification found zero migration defects. The
one schema bug in this phase (invitations queried a non-existent
`redeemed_at` column) was in the app layer, caught by code review, fixed to
`accepted_at`.

## Scratch verification (how to reproduce)

```bash
node supabase/ci/verify-phase03.mjs
```

Requirements: Node 20+, no Docker, no network — it downloads/uses embedded
PostgreSQL binaries under `supabase/ci/`. Expected tail:
`57/57 acceptance checks passed`. Temp data lands in
`supabase/ci/.phase03-pg-data-*` (git-ignored via
`.gitignore: supabase/ci/.phase0*-pg-data-*/`). Delete stale dirs freely;
they are never committed.

## Rollback

063 is additive, so rollback is a drop list. **Take a logical backup first
if 063 was ever applied to a real database** (it has not been — Phase 03
used scratch only).

```sql
-- 1. Cron must be unwired first (see ops-runbook §sweep).
-- 2. Functions (they reference tables):
DROP FUNCTION IF EXISTS public.sweep_expired_trials();
DROP FUNCTION IF EXISTS public.start_trial(UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS public.reject_change_request(UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS public.apply_change_request(UUID, UUID);
DROP FUNCTION IF EXISTS public.transition_subscription(UUID, TEXT, TEXT, TEXT, UUID, JSONB);
DROP FUNCTION IF EXISTS public.apply_usage_adjustment(UUID, TEXT, TEXT, TIMESTAMPTZ, BIGINT, TEXT, UUID);
DROP FUNCTION IF EXISTS public.apply_usage_event(UUID, TEXT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, JSONB);
DROP FUNCTION IF EXISTS public.is_platform_admin(UUID);
DROP FUNCTION IF EXISTS public.is_platform_admin();
-- 3. Tables (children before parents):
DROP TABLE IF EXISTS public.trial_history;
DROP TABLE IF EXISTS public.trial_policies;
DROP TABLE IF EXISTS public.usage_adjustments;
DROP TABLE IF EXISTS public.usage_counters;
DROP TABLE IF EXISTS public.usage_events;
DROP TABLE IF EXISTS public.entitlement_overrides;
DROP TABLE IF EXISTS public.subscription_change_requests;
DROP TABLE IF EXISTS public.subscription_history;
DROP TABLE IF EXISTS public.subscriptions;
DROP TABLE IF EXISTS public.platform_admins;
DROP TABLE IF EXISTS public.plan_entitlements;
DROP TABLE IF EXISTS public.plan_prices;
DROP TABLE IF EXISTS public.plans;
DROP TABLE IF EXISTS public.entitlement_definitions;
```

Dropping `entitlements`/`plans` with dependents must happen in this order
(FKs are `RESTRICT`/`CASCADE` as marked); the list above is ordered.

App rollback: revert the Phase 03 commits (or the single squashed commit if
the exit gate chose squash). The app then contains zero `@/lib/saas`
imports and behaves exactly as Phase 02.

## Post-apply checklist (operator, when 063 eventually ships)

1. Confirm `select count(*) from entitlement_definitions` = 11.
2. Confirm `is_fixture` on every seeded plan price `= true` and amounts `= 0`.
3. Decide the backfill policy (exit gate item) — **nothing grants existing
   orgs access automatically**. If a decision was made, run the approved
   backfill script; otherwise every org is default-deny post-deploy.
4. Wire `sweep-trials` cron (ops-runbook).
5. Grant `platform_admins` to the chosen operators.
6. Watch `[saas/enforce]` logs for deny spikes in the first hour.
