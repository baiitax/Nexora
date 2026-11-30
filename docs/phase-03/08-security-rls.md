# Phase 03 — Security & RLS

## Doctrine

1. **Service role for enforcement, RLS for humans.** Guards
   (`src/lib/saas/enforce.ts`) use the service-role client; org-facing
   pages/APIs use the caller's RLS client and return only rows the caller
   may see. Neither path leaks across orgs.
2. **Platform admin ≠ org role.** `platform_admins` is a separate table with
   self-read only; `is_platform_admin()` is SECURITY DEFINER + STABLE.
   Org membership confers nothing platform-wide and vice versa.
3. **Fail closed.** No resolvable subscription, unknown key, malformed value,
   missing service-role key, DB error — all deny.
4. **Inbound webhook carve-out.** The webhook path never touches
   `@/lib/saas`, so ingestion can never be wedged by an allowance.
5. **Audited mutations only.** Subscription/override/adjustment writes go
   through SECURITY DEFINER RPCs that demand platform admin or service role
   and always write history.

## Grants (authenticated)

| Table | authenticated | Notes |
|---|---|---|
| entitlement_definitions | SELECT | catalogue is public-ish metadata |
| plans, plan_prices | SELECT WHERE status IN ('active','retired') | drafts hidden |
| plan_entitlements | SELECT | values only, no secrets |
| trial_policies | SELECT | |
| platform_admins | SELECT WHERE user_id = auth.uid() | self-read for UI gating |
| subscriptions, subscription_history, entitlement_overrides, usage_events, usage_counters, usage_adjustments, trial_history | SELECT WHERE `is_account_member(account_id,'admin')` | commercial data = org admins |
| subscription_change_requests | SELECT (admin) + INSERT (admin, `status='pending'`, `requested_by=auth.uid()`) | no UPDATE/DELETE grant |
| everything else (writes) | none | service role only |

No table grants UPDATE/DELETE to `authenticated`. All state changes flow
through RPCs or the service role.

## Policy semantics notes

- `is_account_member(account_id, role)` (migration 061) checks
  `account_memberships.status='active'` — suspended/removed members lose
  commercial visibility immediately.
- `subscriptions_one_inflight` guarantees ≤1 in-flight subscription per org
  at the storage level — the transition machine can't strand two actives.
- `entitlement_overrides_one_active` — at most one un-revoked override per
  (org, key); creating a second fails at the index, not silently.
- `usage_events_idempotent` — replaying a duplicated metering call is a
  no-op, so a retried request can't double-charge quota.
- Triggers: `set_updated_at` on the tables that carry `updated_at`.

## Attack-surface review (what an org admin CAN do)

- Request plan changes (pending only) — cannot approve, cannot apply,
  cannot target an org but their own (RLS on account_id).
- Read own org's commercial data — cannot read another org's.
- Cannot insert overrides, adjustments, subscriptions, or platform-admin rows
  (no grant + no policy).

## Attack-surface review (what an org agent/viewer CAN do)

- Nothing commercial. The Billing tab hides for non-admins and
  `/api/saas/summary` returns 403.

## Service-role dependency (blast radius)

If `SUPABASE_SERVICE_ROLE_KEY` is unset/unusable: every gate denies,
`/api/v1` hard-403s, outbound sends fail closed. Nothing is served on stale
or guessed entitlements. Incident procedure: restore the key → gates recover
instantly (no state to rebuild) — see ops-runbook.

## Verification

`verify-phase03.mjs` (embedded PostgreSQL scratch, applies all migrations
then asserts): multi-org RLS isolation on new tables, membership-rank
behavior, override precedence + expiry, one-in-flight uniqueness, usage
idempotency under replay + concurrency, atomically-incremented counters,
legality matrix of the transition machine, one-trial-ever, sweep behavior,
catalogue ↔ seed parity. 57/57 passing. See
[`14-rls-acceptance-matrix.md`](./14-rls-acceptance-matrix.md) for the
per-table matrix and
[`09-migration-and-rollback.md`](./09-migration-and-rollback.md) for scratch
verification details.

## Known residual risks

See [`13-limitations-and-followups.md`](./13-limitations-and-followups.md):
state changes bypass RLS via the service role by design; browser-issued
inserts under RLS can create contacts/broadcast rows without hitting any
entitlement gate (Meta-send endpoints are the backstop); `/api/saas/check`
exposes org counts to any org member (by design for UI affordances).
