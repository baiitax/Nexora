# Phase 03 — Data Model (migration 063)

14 new tables, all RLS-enabled, no existing table altered.
`is_fixture = true` everywhere a plan/price/trial seed row exists.

## Tables

### `entitlement_definitions`
Canonical catalogue. `key TEXT PK`, `kind IN ('limit','capability')`, `unit`
(`connections|seats|contacts|messages|broadcasts|credits|calls|automations`),
`name`, `description`. Seeded with the 11 keys in `catalogue.ts`; verified
1:1 by `verify-phase03.mjs`.

### `plans`
`key UNIQUE`, `name`, `status IN ('draft','active','retired')`,
`is_fixture BOOLEAN DEFAULT true`, `sort_order`. Seeded: `fixture_starter`,
`fixture_growth`, `fixture_scale` (all fixtures).

### `plan_prices`
`plan_id → plans`, `currency` (3-char), `interval IN ('month','year')`,
`amount_minor BIGINT ≥ 0`, `status`. Unique partial index
`plan_prices_one_active` — at most one ACTIVE price per
(plan, currency, interval). Seeds: USD month 0 for each fixture plan.

### `plan_entitlements`
`(plan_id, entitlement_key)` PK, `value JSONB`. Limit shape:
`{"limit": 123}` or `{"limit": null}` (unlimited). Capability shape:
`{"enabled": bool}`. FK `entitlement_key → entitlement_definitions` with
`ON DELETE RESTRICT`.

### `platform_admins`
`user_id PK → auth.users`, `role IN ('platform_admin','platform_support')`,
`note`, `created_by`. **Not** an org role. Self-read RLS so the UI can gate
itself; all writes via service role. `is_platform_admin()` (no-arg) and
`is_platform_admin(uuid)` (SECURITY DEFINER, STABLE) back every admin check.

### `subscriptions`
One subscription per org at a time (unique partial index
`subscriptions_one_inflight` over status IN trialing/active/past_due/grace).
`status IN ('trialing','active','past_due','grace','suspended','canceled','expired')`.
`payment_status` is an honest placeholder (`unconfigured` default; Phase 04
owns it), `provider` reserved, `source IN ('manual','fixture','trial_policy','change_request','migration')`.
`current_period_start/end`, `trial_ends_at`, `cancel_at_period_end`,
`canceled_at`, `cancel_reason`, `metadata`.
Indices: partial on `(status, trial_ends_at)` for the trial sweep;
`(account_id, created_at DESC)`.

### `subscription_history`
Append-only audit: `from_status` → `to_status`, `reason` (required),
`actor_kind IN ('platform_admin','system','account','migration')`,
`actor_user_id`, `metadata`. Written only by `transition_subscription`.

### `subscription_change_requests`
Org admins request; platform admins apply. `request_type IN
('upgrade','downgrade','cancel','reactivate')`, `target_plan_id`,
`status IN ('pending','approved','rejected','applied')` (see the RPC —
apply sets `applied`), `requested_by`, `decided_by/at`, `note`.
`change_requests_admin_insert` allows org admins to insert `pending` rows
with `requested_by = auth.uid()` only — they can never self-apply.

### `entitlement_overrides`
Per-org wins over plan. `value JSONB`, `reason TEXT NOT NULL` (auditable),
optional `expires_at`, `created_by`, `revoked_at`/`revoked_by`.
Unique partial index `entitlement_overrides_one_active` — at most one active
(un-revoked) override per (org, key).

### `usage_events`
Append-only meter log. `quantity > 0`, `idempotency_key`, `source`,
`occurred_at`, `metadata`. Unique partial index
`usage_events_idempotent (account_id, idempotency_key)`.
Note: replay semantics are per-account on the key — two different entitlement
keys MUST NOT share an idempotency key.

### `usage_counters`
Running monthly/lifetime totals. PK
`(account_id, entitlement_key, period_kind, period_start)`. `quantity ≥ 0`.
Only ever mutated by `apply_usage_event` / `apply_usage_adjustment` — atomically.

### `usage_adjustments`
Signed corrections (`delta <> 0`) + mandatory `reason` + `created_by`. The
audit trail for manual credit/debit of counters; applied via
`apply_usage_adjustment` which writes both adjustment row and counter.

### `trial_policies`
`key UNIQUE`, `plan_id`, `trial_days 1..365`, `is_default` (unique partial —
≤1 default), `is_fixture`. Seed: `fixture_default` (14 days, fixture_starter).

### `trial_history`
One trial per org per policy enforced by `start_trial` (NOT by table
constraint): `account_id`, `policy_id`, `subscription_id`, `started_at`,
`ends_at`, `outcome IN ('active','expired','canceled','converted')`, `reason`.

## Enum-like domains

- Subscription status machine — see [`07-lifecycle-and-trials.md`](./07-lifecycle-and-trials.md).
- In-flight (billing-participating) statuses: `trialing`, `active`,
  `past_due`, `grace`. Everything else resolves entitlements to **deny**.
