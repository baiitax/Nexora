# Phase 01 — Identity & Multi-Tenancy: Implementation Notes

**Date:** 2026-11-29
**Status:** Code + migration complete and verified locally. Pending: staging Supabase rollout, browser e2e, Phase 01 formal acceptance sign-off.

## What shipped

### Database (`supabase/migrations/061_account_memberships.sql`)

1. **`account_memberships`** — `(account_id, user_id)` unique, `role account_role_enum`, `status ∈ (active, suspended, removed)`, indexed partials on `(user_id)` / `(account_id)` where active, RLS-enabled. Members can read their orgs' rosters; all writes flow through SECURITY DEFINER RPCs (no DML policies for `authenticated`).
2. **Backfill** — one active membership per existing `profiles` row; idempotent.
3. **`is_account_member(target, min_role)`** — reimplemented over memberships. **Every existing RLS policy in the database (164+) inherits multi-org semantics through this one function** — the cutover has no per-policy drift by construction.
4. **Dropped `idx_accounts_one_per_owner`** — the 017 one-org-per-owner unique index, which blocked multi-org ownership (found by the verification harness: ownership transfer deadlocked on it).
5. **Signup trigger** creates account + profile + active membership atomically.
6. **`list_my_accounts()`** — switcher feed (id, name, role, currency, joined_at), SECURITY DEFINER, `authenticated`-granted.
7. **Member RPCs now take `p_account_id` explicitly** (old 2-arg forms dropped): `set_member_role(account, user, role)`, `remove_account_member(account, user)` returns NULL or the new personal account, `transfer_account_ownership(account, target)`. All keep the 047/055 anti-deadlock profile lock and the 055 integrity property (removed member's org assignments are released to the unassigned pool). Removal no longer force-relocates a user who still has other org memberships; a personal account is created only when the user would otherwise be stranded.
8. **`redeem_invitation` is additive** — accepts create/reactivate a membership; the caller's other organizations, profile mirror (unless unset) and data are untouched. Replay and already-a-member guards retained.
9. `profiles.account_id` / `account_role` kept as **legacy mirrors** for backwards compatibility (single source of truth is now `account_memberships`). Phase 01 follow-up: drop in migration `062` once nothing reads them.

### Application layer

| Artifact | Change |
|---|---|
| `src/lib/auth/active-account.ts` (+ test) | Isomorphic pure selection logic; cookie/storage hint validated server-side |
| `src/lib/auth/account.ts` | `getCurrentAccount()` resolves the ACTIVE org from `account_memberships` (cookie `nx_active_account`, falling back to oldest membership); legacy profiles-mirror fallback retained for pre-061 deploys; `AccountContext` gains optional `memberships` |
| `src/lib/auth/account.test.ts` | Mock upgraded (thenable builder, `in()`, cookie mock); 4 new membership-path tests |
| `src/app/api/account/switch/route.ts` | New `POST` endpoint; validates target against the caller's active memberships (403 otherwise — no org oracle); sets httpOnly `nx_active_account` cookie |
| `src/app/api/account/members/[userId]/route.ts` | Passes `ctx.accountId` to RPCs |
| `src/app/api/account/transfer-ownership/route.ts` | Passes `ctx.accountId` |
| `src/hooks/use-auth.tsx` | Loads memberships (`list_my_accounts` RPC), resolves active org (localStorage hint validated against list), exposes `accounts` / `activeAccountId` / `switchAccount()` (POST → reload — strongest possible client-state purge); falls back to profile mirror on pre-061 schemas |
| `src/components/layout/org-switcher.tsx` | New sidebar switcher (solo org → static strip; multi-org → dropdown with role chips) |
| `messages/{en,ko,pt,es}.json` | New keys: `switchOrganization`, `yourOrganizations`, `switchFailed` |
| `src/components/layout/sidebar.tsx` | Strip replaced by `<OrgSwitcher />` |

### Verification evidence (2026-11-29)

- `tsc --noEmit` **PASS** · `eslint` **0 errors** (40 pre-existing warnings, unchanged) · `vitest run` **161 files / 1,737 tests PASS** (incl. 5 new).
- **Live DB acceptance** (`supabase/ci/verify-phase01.mjs`, embedded PostgreSQL 17): all 60 migrations apply (030-family pgvector shimmed — extension absent on vanilla Postgres, unrelated to this phase); **22/22 checks PASS**, including:
  - signup → active membership + profile mirror;
  - additive redemption (other orgs, mirror, data untouched); replay rejected; already-a-member rejected;
  - `list_my_accounts` ordering; membership-aware RLS via `is_account_member` (Amina ✗ Bilal's org, Chidi ✗ everything, Bilal ✓ both);
  - role promote/demote, ownership transfer (owner-only), removal integrity (membership → removed; org conversations unassigned; other orgs untouched; RLS revokes access immediately).
- The harness caught one **real latent defect** (dropped unique index `idx_accounts_one_per_owner`) — fix included in 061.

## Deploy order

1. Apply `061_account_memberships.sql` (app keeps working: RLS semantics unchanged for single-org users).
2. Deploy app. Org switcher becomes visible for multi-org users.
3. Monitor: membership RPC errors, `nx_active_account` confusion (expect none — invalid hints degrade to oldest membership).

## Remaining Phase 01 work (this repo, next sessions)

- [ ] Apply on a staging Supabase project; run `supabase/ci/verify-schema.sql`; re-run harness.
- [ ] Browser e2e (Playwright): switch flow with realtime purge, invite → join → switch → access checks.
- [ ] `062` migration: drop `profiles.account_id` / `account_role` mirrors after code stops reading them (use-auth fallback removal).
- [ ] `getCurrentAccount` fallback removal once 061 is guaranteed deployed.
- [ ] Realtime re-subscription scoping per org (currently: reload on switch; finer-grained channel teardown with Phase 08).
- [ ] Formal acceptance against PRD §25 Phase 01 checklist with an independent reviewer.

## Behavior-change notes (call out in release notes)

- **Invitation redemption no longer deletes the caller's empty personal account** — orgs are additive now.
- **Removing a member who still has another org keeps that org**; a fresh personal account is created only when removal would strand the user.
- **`set_member_role` / `remove_account_member` / `transfer_account_ownership` now require an explicit organization** (the caller's ACTIVE org, resolved server-side) — any external API consumers of these RPCs must pass `p_account_id`.
