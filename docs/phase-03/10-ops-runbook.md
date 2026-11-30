# Phase 03 — Ops Runbook

Audience: on-call / ops. All SQL runs against the production database with
database-owner privileges; the app never self-elevated.

## Grant platform admin

```sql
insert into public.platform_admins (user_id, role, note)
values ('<auth-user-uuid>', 'platform_admin', 'ticket #1234');
```
`platform_support` is read-mostly in the UI today (no hard distinction
enforced server-side beyond `is_platform_admin()`); role granularity is a
follow-up.

## Grant an org an override (one entitlement, one org)

Prefer the admin console (`/admin → Overrides`). SQL equivalent:

```sql
insert into public.entitlement_overrides
  (account_id, entitlement_key, value, reason, expires_at, created_by)
values ('<acct>', 'messages.outbound.monthly', '{"limit": 50000}',
        'incident make-good, ticket #4321', now() + interval '14 days',
        '<admin-user-uuid>');
```
Revoke with `update … set revoked_at = now(), revoked_by = …`. Never DELETE.

## Manual usage adjustment

Prefer admin console (usage adjustments page). SQL:

```sql
select public.apply_usage_adjustment(
  '<acct>', 'messages.outbound.monthly', 'month',
  date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
  -500, 'double-counted batch on 2026-11-30, ticket #987',
  '<admin-user-uuid>');
```
Negative delta credits headroom back; positive debit (e.g. clawback). Every
call writes `usage_adjustments` — auditable by construction.

## Repair a stuck subscription

Symptoms: org can't send despite active plan, or vice versa.

1. Inspect: `select * from subscriptions where account_id = '<acct>' order by created_at desc;`
2. Find missing history: `select * from subscription_history where account_id='<acct>' order by created_at desc;`
3. Correct via RPC (never raw UPDATE — history is the audit):
   ```sql
   select public.transition_subscription('<sub-id>', 'active',
     'repair: stuck past_due after failed backfill, ticket #777',
     'platform_admin', '<admin-uuid>');
   ```
4. If the in-flight unique index blocks insertion (two in-flight rows),
   resolve the stale one via `transition_subscription` itself — there is no
   supported path that skips history.

## Start / end a trial manually

```sql
select public.start_trial('<acct>', 'fixture_default', '<admin-uuid>');
-- force-lapse:
select public.transition_subscription('<sub-id>', 'expired', 'manual lapse, ticket #888',
  'platform_admin', '<admin-uuid>');
```

## Wire the trial sweep cron

`POST /api/saas/cron/sweep-trials` header `x-cron-secret: $CRON_SECRET`.
Vercel: `vercel.json` crons entry (or dashboard), hourly. Hostinger/manual:
system cron with curl. Confirm `{swept: n}` and check `subscription_history`
rows with reason `trial_elapsed_without_conversion`.

## "Org says it can't send" — 3-minute triage

1. `select status from subscriptions where account_id='<acct>' and status in ('trialing','active','past_due','grace');`
   → empty? Backfill/grant missing (expected default-deny) → route to commercial decision.
2. `select key, quantity from usage_counters where account_id='<acct>' and period_start = date_trunc('month', now() AT TIME ZONE 'UTC');`
   → exhausted `messages.outbound.monthly`? Raise limit via override or plan change request.
3. `select * from entitlement_overrides where account_id='<acct>' and revoked_at is null and (expires_at is null or expires_at > now());`
4. Service role healthy? Check logs for `[saas/enforce] service role unavailable`.
5. Broadcast mid-flight failure? Check `broadcasts.delivery_lease_until` and the resume endpoint.

## Monitoring queries

```sql
-- orgs nearing monthly limits (top consumers)
select c.account_id, c.entitlement_key, c.quantity, p.name as plan
from usage_counters c join subscriptions s on s.account_id = c.account_id
join plans p on p.id = s.plan_id
where c.period_start = date_trunc('month', now() AT TIME ZONE 'UTC')
order by c.quantity desc limit 50;

-- past_due backlog
select account_id, updated_at from subscriptions
where status = 'past_due' order by updated_at;
```

## Environment variables added in Phase 03

None beyond Phase 02's. `CRON_SECRET` powers the sweep route (same var the
existing `/api/saas/cron/*` family uses). **No new required secrets** — the
service-role key was already present.

## Log lines to alert on

- `[saas/enforce] service role unavailable` → pages immediately (everything denies).
- `[saas/enforce] … denying` spike → either an incident or default-deny rollout surprise; triage with org id from the log line.
- `[saas] recordUsage failed` → metering drift; check `apply_usage_event` grant/function health.
- `[saas/enforce] guard… called on … key` → catalogue/app mismatch (bug).
