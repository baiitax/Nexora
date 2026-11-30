**Superseded by `16-exit-gate-remediation-report.md` (2026-11-30):** the remediation assignment (R1–R8) resolved the engineering blockers recorded here; the build remains unvalidated. This document is kept for the audit trail.

# Phase 03 — Exit Gate Report (W10) — STOP FOR HUMAN REVIEW

**Phase:** 03 — SaaS Control Plane
**Date:** 2026-11-30 (UTC)
**Mandate:** 10-workstream order; no payments; no invented commercial policy;
additive migration only; RLS + concurrency tests; 15 docs; stop at exit gate.

---

## Verdict requested from the reviewer

Phase 03 is **feature-complete and green on its accepted validation surface**
(`tsc · eslint (0 errors) · vitest 166/1 774 · verify-phase03.mjs 57/57`),
but it is **not deployable as-is by deliberate design**: migration 063 was
never applied to a real database, no org holds a subscription, and the
commercial catalog does not exist (fixtures only). Nothing in this phase
moved money or real data.

**Do not merge/deploy this branch before deciding the items in §5.**

---

## 1. What was delivered

| # | Workstream | Status | Evidence |
|---|---|---|---|
| 2 | DB migration | ✅ `063_saas_control_plane.sql` — 14 tables, 2 helpers, 7 lifecycle RPCs, full RLS, fixture seed | scratch PG 57/57 (re-run 2026-11-30 00:25) |
| 3 | Domain services | ✅ `src/lib/saas/*` with unit tests | `resolve.test.ts` 12, `limits.test.ts` 6, `periods.test.ts` 3, `machine.test.ts` 5 |
| 4 | Platform admin API + UI | ✅ `/api/admin/*` (`requirePlatformAdmin`) + `/admin` console (overview, plans, subscriptions, change requests, trials, overrides, adjustments, platform admins) + `/api/saas/*` (summary, change-requests, cron sweep-trials) | `src/app/api/admin/*`, `src/app/(dashboard)/admin/*`, `src/components/admin/*` |
| 5 | Org Billing tab | ✅ `?tab=billing` — plan/status/usage meters/change-request buttons (no money) | `billing-panel.tsx`, settings-sections, sidebar, i18n ×5 |
| 6 | Module integrations | ✅ gate map: send-message core · engine sends (flows/automations/AI auto-reply) · broadcasts (legacy 403-before-send, resume with claim-release on deny, v1 campaign+recipient meters, wizard pre-flight + mid-send stop) · AI (draft/playground capability+credit, auto-reply skip-on-deny) · contacts (v1 server gate + 2 UI pre-flights) · invitations (seats: memberships+pending invites) · automations (active-slot on create/activate, transition-only on PATCH) · **every /api/v1 call** (`requireApiKey`: api.access capability + api.calls.monthly guard+meter) · flows (create + activate) | `05-enforcement-points.md` |
| 7 | Security / QA | ✅ RLS acceptance matrix + concurrency acceptance via `verify-phase03.mjs` (embedded PG; replay-idempotency, one-in-flight, one-override, one-trial, counter atomicity under concurrency, transition legality matrix) | `08-security-rls.md`, `14-rls-acceptance-matrix.md`, `verify-phase03.mjs` |
| 8 | Docs | ✅ 15 files in `docs/phase-03/` + plan + this report + implementation summary | `docs/phase-03/*` |
| 9 | Validation | ✅ recorded, incl. the failed/orphaned `next build` (NOT validated) and the embedded-PG caveat | `11-validation-report.md` |
| 10 | Exit gate | ← **you are here** | this file |

Deliberately excluded (non-goals held): payments/provider/checkout/dunning/
tax · invented pricing (fixtures only) · production migration execution ·
subscription backfill (see §5-D1) · PII/content in usage metadata · any
Phase 04 work.

Inbound WhatsApp webhook ingestion is untouched — never gated (doctrine held;
grep confirms no `@/lib/saas` imports in the webhook path).

---

## 2. Real defects found & fixed during Phase 03

1. `middleware` `protectedPaths` missing `/admin` → signed-out visitors could
   reach the admin shell (UI gate only; API was already guarded). Fixed +
   `middleware.test.ts` 16/16.
2. Invitations seat gate initially queried a non-existent `redeemed_at`
   column → fixed to `accepted_at` per 017 schema; RLS verified so org
   admins can count the roster.
3. Vitest default reporter crashes (`Map.groupBy`) on failure summaries →
   documented; tap reporter used; all suites green.
4. `/api/saas/check` live-count for automations used non-existent
   `enabled` column → corrected to `is_active`.
5. `usage_events` idempotency scope is per-account — v1 broadcast metering
   keys made unique per entitlement (`v1-broadcast-campaign:` /
   `v1-broadcast-messages:`).
6. Browser fan-out treated a mid-run 403 like any failure (would fail whole
   batches but continue to exhaustion) → now stops with recipients pending
   and a clear resume-after-upgrade message.
7. Engine sends (flows/automations) initially bypassed the outbound
   allowance → now gated at 6 send functions; allowance failure throws
   `OUTBOUND_ALLOWANCE_ERROR`.

## 3. Explicitly UNVERIFIED / not done

- **Migration 063 has never run against a real database.** Verification is
  embedded scratch PG only. Any applied-environment surprise (pooling,
  hosted JWT claims, lower PG version) is unquantified.
- **`next build` is NOT validated** (orphaned process killed mid-run;
  sandbox then starved). Do not infer a green build from anything.
- No connected-environment walkthrough of `/admin` or Billing tab in a real
  browser (components follow existing patterns; zero manual UI verification).
- `/api/saas/check` has no per-user rate limit; counts are cheap reads.
- Contacts/broadcasts can still be inserted client-side bypassing gates —
  see limitations L1/L2/L11.
- Unmeasured code coverage (no tool configured).

---

## 4. Risk register (top)

| # | Risk | Severity | Mitigation |
|---|---|---|---|
| R1 | Deploy + default-deny ⇒ **every org loses all outbound messaging** until subscriptions exist | High | Gate decision D1 below; if unbackfilled, communicate + flip quickly |
| R2 | Service-role key missing/invalid ⇒ total outbound + v1 outage (fail-closed) | Medium | env audit at deploy; alert on `[saas/enforce] service role unavailable` |
| R3 | Fixture plans mistaken for real offer | Medium | docs call-outs everywhere; unflag requires D2 (commercial catalog) |
| R4 | Hosted-PG differences surface on first real apply | Medium | apply to a staging/preview branch first; re-run the 14-rls accept matrix there |
| R5 | Orgs on nobody's plan keep flows/automations running but cannot send | Low | resume-after-upgrade flow works (resume gate) |
| R6 | Broadcast wizard pre-flight says OK, then org disappears mid-send (tiny race at exact quota edge) | Low | per-batch 403 stop leaves remainder pending; Resume after upgrade works |

---

## 5. Decisions required at this gate

**D1 — Subscription backfill for existing orgs (BLOCKING for deploy).**
Post-deploy all orgs are default-deny. Choose one:
(a) one-time override per org → `fixture_scale` with a sunset date (recommended default, fastest, reversible);
(b) grandfather onto the future commercial Growth plan;
(c) no backfill — hard cutover with comms.
This is a commercial call; it has NOT been made.

**D2 — Commercial catalog.** Replace fixtures with an approved catalog
(names/prices/currencies/intervals/tax), unflag `is_fixture`, retire fixtures.
Owner: commercial. Until then nothing may be sold.

**D3 — Credit policy.** 1 generation = 1 AI credit today. Confirm or
token-weight.

**D4 — Trial.** 14-day fixture_default trial: confirm days + plan, and when
trials start for new signups (currently no signup hook calls `start_trial`).

**D5 — Fan-out metering.** Accept per-recipient-only metering for dashboard
broadcasts (no `broadcasts.monthly` campaign charge), or authorize a server
route for campaign creation in Phase 04.

**D6 — Deploy posture.** Recommended: staging branch apply of 063 → run
14-rls matrix there → internal org dogfood with overrides → production apply
+ cron wire → monitor deny logs for 48h. Approve or amend.

**D7 — Build gate.** Require a green `npm run build` in CI before merge
(recommended), or accept CI-less validation as-is.

**D8 — Commits.** The tree is **uncommitted** as of this report
(`git status`: 40+ modified/untracked paths). If the gate approves, create
the Phase-03 commit(s) (suggested split: schema+verifier → saas domain +
gates → admin/billing UI → docs). Say the word and I'll commit.

**D9 — Phase 04.** Not started; will not start without explicit instruction.

---

## 6. How to review this gate

1. `git diff` (unstaged) + new files under `src/lib/saas/`, `src/app/api/admin|saas`, `src/app/(dashboard)/admin`, `docs/phase-03/*`, `supabase/migrations/063*`.
2. Run: `npx tsc --noEmit && npm test && node supabase/ci/verify-phase03.mjs`.
3. Read `05-enforcement-points.md` and strike whatever you dispute.
4. Decide D1–D9 above, in writing on this document.

**Phase 03 stops here. Phase 04 will not begin without an explicit
"proceed".**
