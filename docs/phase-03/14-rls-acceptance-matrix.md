# Phase 03 — RLS Acceptance Matrix

Roles: **SA** service role · **PA** platform admin · **OWN** org owner ·
**ADM** org admin · **AGT** org agent · **VWR** viewer ·
**NONE** non-member. ✓ = allowed, ✗ = denied, — = no grant.

## Commercial tables

| Operation | SA | PA | OWN/ADM (own org) | AGT/VWR | NONE (other org) |
|---|---|---|---|---|---|
| SELECT plans / plan_prices (active,retired) | ✓ | ✓ | ✓ | ✓ | ✓ |
| SELECT plans (draft/retired-only? retired visible) | ✓ | ✓ | ✓ | ✓ | ✓ |
| INSERT/UPDATE/DELETE plans, prices | ✓ | ✗* | ✗ | ✗ | ✗ |
| SELECT entitlement_definitions, plan_entitlements, trial_policies | ✓ | ✓ | ✓ | ✓ | ✓ |
| SELECT subscriptions (+history, overrides, counters, events, adjustments, trial_history) | ✓ | ✓ | ✓ | ✗ | ✗ |
| INSERT/UPDATE/DELETE subscriptions, overrides, counters… | ✓ | ✗* | ✗ | ✗ | ✗ |
| SELECT subscription_change_requests | ✓ | ✓ | ✓ | ✗ | ✗ |
| INSERT change_request (pending, requested_by=self) | ✓ | ✓ | ✓ | ✗ | ✗ |
| INSERT change_request (status≠pending / spoofed requester) | ✓ | ✗ | ✗ | ✗ | ✗ |
| UPDATE/DELETE change_requests | ✓ | ✗* | ✗ | ✗ | ✗ |
| SELECT platform_admins (self row only) | ✓ | ✓ self | ✓ self | ✓ self | ✓ self |
| INSERT platform_admins | ✓ | ✗* | ✗ | ✗ | ✗ |
| EXECUTE transition_subscription / apply_change_request / reject_change_request | ✓ (auth.uid()=NULL) or ✗ | ✓ | ✗ | ✗ | ✗ |
| EXECUTE apply_usage_event (metering RPC) | ✓ | ✓† | ✓† | ✓† | ✓† |
| EXECUTE apply_usage_adjustment | ✓ or ✗ | ✓ | ✗ | ✗ | ✗ |
| EXECUTE start_trial | ✓ (any) | ✓ | ✓ (own org admin) | ✗ | ✗ |
| EXECUTE sweep_expired_trials | ✓ or ✗ | ✓ | ✗ | ✗ | ✗ |
| EXECUTE is_platform_admin() | ✓ | ✓ | ✓ | ✓ | ✓ |

\* Platform admin does not bypass RLS directly — admin actions go through the
service role (hence SA) or through RPCs with an internal `is_platform_admin`
check. Direct table UPDATE/DELETE is granted to nobody but the owner.
† `apply_usage_event` is executable to authenticated but the
`resolveEntitlements` path never calls it from the browser; it is called
server-side only. The EXECUTE grant exists for symmetry with future Edge
functions; replay safety makes accidental invocation benign.

## is_account_member rank semantics (from 061, re-used here)

- `is_account_member(x)` — any active membership in org x.
- `is_account_member(x, 'admin')` — active membership with role in (owner, admin).
- Commercial SELECT requires 'admin'; catalogue SELECT is open to members
  (needed for UI affordances like "current plan" badge later).

## Negative cases that MUST hold (verify-phase03.mjs covers)

1. Agent of org A cannot SELECT `subscriptions` of org A. (403/empty SET)
2. Admin of org A cannot SELECT `subscriptions` of org B.
3. Viewer of org A cannot INSERT a change_request.
4. Admin of org A cannot INSERT change_request with `requested_by ≠ auth.uid()`.
5. Admin cannot UPDATE subscription_change_requests (e.g. self-approve).
6. Nobody except service role/PA transitions a subscription.
7. Override insert via authenticated client fails (no grant).
8. SC counter increments under concurrent `apply_usage_event` calls —
   no lost update; replay of same idempotency key adds 0.
9. `subscriptions_one_inflight`: second in-flight INSERT rejected.
10. `entitlement_overrides_one_active`: second un-revoked override rejected.
11. Trial history: second `start_trial` for same (org, policy) rejected.
12. `transition_subscription` illegal edge (e.g. `canceled → grace`) rejected.

## How to re-verify after any policy edit

```bash
node supabase/ci/verify-phase03.mjs
```
(Embedded scratch PG; applies 001→063; prints per-check PASS/FAIL and a
final n/57. See 09-migration-and-rollback.md §Scratch verification.)

Manual spot-check (psql against a scratch branch/preview DB):

```sql
set role authenticated;            -- or SET request.jwt.claims for claims
select * from subscriptions;       -- expect 0 rows for non-admin caller
select public.is_platform_admin(); -- expect false
```

## Known gaps in the matrix

- Hosted PostgREST behavior (JWT claim extraction, `auth.uid()` under the
  real API) is emulated in scratch, not observed on the hosted platform.
  Post-deploy, re-run the matrix via a preview branch before production.
- `platform_support` role is not yet differentiated from `platform_admin`
  server-side.
