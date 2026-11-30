# Phase 03 — Lifecycle: subscriptions, change requests, trials

## Subscription states

```
                 ┌─────────┐  trial elapsed   ┌─────────┐
                 │trialing ├─────────────────►│ expired │──► active (reactivate)
                 └────┬────┘                  └─────────┘
                      │ conversion (payment OK — Phase 04)
                      ▼
   ┌─────────┐   ┌────────┐  fail   ┌──────────┐  grace   ┌───────┐
   │canceled │◄──┤ active ├────────►│ past_due ├─────────►│ grace │
   └────┬────┘   └────────┘         └────┬─────┘          └───┬───┘
        │          ▲   ▲                 │                    │
        └── active ┘   └─────────────────┴────────────────────┘
                      (past_due/grace → active on payment OK)
        active/past_due/grace ──► suspended ──► active (reactivate) | canceled
```

Legal transitions are enforced inside `transition_subscription` (SQLSTATE
P0001 on illegal). `canceled → active` and `expired → active|trialing` are
the only "resurrection" edges — both are explicit, reason-required, and
platform-admin/service-role gated.

Caller gate for the RPC: `auth.uid() IS NULL` (service role) or
`is_platform_admin(auth.uid())`. Orgs **cannot** self-transition.

`In-flight = trialing | active | past_due | grace` — the resolver reads
plan values for these; everything else entitles to **deny**. `past_due` and
`grace` keep access deliberately: dunning UX and grace-period policy are
Phase 04 product decisions, not enforcement side effects.

Every transition appends to `subscription_history`
(`from_status → to_status`, mandatory `reason`, `actor_kind`,
`actor_user_id`, `metadata`) in the same transaction.

## Change requests (org asks, platform decides)

1. Org admin `POST /api/saas/change-requests` → row `status='pending'`.
   RLS `change_requests_admin_insert` pins `requested_by = auth.uid()` and
   `status = 'pending'` — an org admin cannot forge `approved` rows or
   apply someone else's request.
2. Platform admin reviews in `/admin` (console page: change requests).
3. `apply_change_request(request_id)` (SECURITY DEFINER):
   - `upgrade|downgrade` → plan swap, period reset to 1 month, history row
     (`reason = 'plan_change:<type>'`), request → `applied`.
   - `cancel` → `transition_subscription(… 'canceled', reason from request …)`.
   - `reactivate` → `transition_subscription(… 'active', …)`.
4. `reject_change_request(request_id, note)` → `rejected` with note.
   Both RPCs lock the request row `FOR UPDATE`; double-apply is impossible
   (`status <> 'pending'` short-circuits).

Immediate cancel semantics in Phase 03 (no provider exists to prorate):
cancel takes effect on apply. The UI copy says so.

## Trials

- `trial_policies` — named policies bound to a plan, `trial_days 1..365`,
  at most one `is_default`. Seed: `fixture_default` → 14 days,
  `fixture_starter` (fixture).
- `start_trial(account, policy_key)` — one trial per policy per org
  **ever** (checked against `trial_history`, not a table constraint);
  refuses when an in-flight subscription exists. Creates `trialing`
  subscription + history + trial_history row atomically. Callable by org
  admins (`is_account_member(account,'admin')`) or platform admins/service.
- `sweep_expired_trials()` — service-role cron; transitions lapsed
  trialing subscriptions to `expired` and closes their `trial_history`.
  `FOR UPDATE SKIP LOCKED` so overlapping cron runs are safe.
  Wire to the deploy platform's scheduler (see ops-runbook).

## Cron: `/api/saas/cron/sweep-trials`

POST with header `x-cron-secret: $CRON_SECRET` (same pattern as the existing
`/api/saas/cron/*` family). Returns `{ swept: <n> }`. Recommended cadence:
hourly. If unset, trials lapse but nothing flips them until the next
successful sweep — entitlement resolution then denies (expired ∉ in-flight),
which is the safe direction.

## Billing tab (org-facing, read-only money)

`Settings → Billing` (`?tab=billing`, `billing-panel.tsx`):
current plan + status, period bounds, usage meters vs limits, trial
countdown, and cancel/upgrade/downgrade **request** buttons (no payment).
Data via `GET /api/saas/summary` (admin-only).

## Platform admin console (`/admin`)

Overview · Plans · Subscriptions · Change requests · Trials · Overrides ·
Usage adjustments · Platform admins. All routes require
`requirePlatformAdmin()`; the UI additionally hides itself from non-admins.
Reads are service-role; writes go through the lifecycle RPCs so history is
always written. **There is no "apply price change with money" button —
prices are fixture metadata until Phase 04.**
