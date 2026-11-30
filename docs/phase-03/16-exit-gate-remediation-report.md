# Phase 03 Exit-Gate Remediation Report

**Date:** 2026-11-30
**Status:** REMEDIATION COMPLETE — awaiting explicit Phase 03 acceptance. NOT authorized for production deployment/migration. Phase 04 NOT started.
**Supersedes:** 15-exit-gate-report.md (pre-remediation gate, left in place as the historical record).
**Commits (local only, no push):** `d5def2e` schema+harness · `936fca6` enforcement domain · `337c35f` routes+console+UI · `c5ede1f` docs · (this report committed after verification — SHA recorded in git log)

---

## 1. Verdict

The Phase 03 remediation assignment is complete to the extent this environment allows. The three engineering blockers from the pre-remediation gate (insertion-bypass, missing campaign-level metering, unauthenticated/unlimited `/api/saas/check`) are **resolved and tested**. Migration 063 was re-verified against an isolated staging-equivalent database seeded with pre-existing production-shaped data, including a 064 follow-up that closes the insert bypass at the database. RLS + cross-tenant isolation is exercised across both harnesses. The full validation suite is green **except the production build**, which could not be completed in this 2 GB / 2-CPU sandbox (details and exact outcomes in §5). Phase 03 remains **not accepted** until a human reviews this report and explicitly accepts, and until a build runs on adequate hardware.

## 2. Resolved blockers (pre-remediation → now)

| # | Blocker / gap | Resolution | Evidence |
|---|---|---|---|
| R1 | **Client-side contacts INSERT bypassed every entitlement** (contact-form, CSV import, wizard CSV audience, `/api/saas/check` was advisory-only) | New server routes with service-role persistence + live capacity checks: `POST /api/contacts`, `POST /api/contacts/import` (ONE `contacts.max` decision per batch — a 1000-row file cannot race a single free slot). Migration **064** drops direct INSERT for `authenticated` on `contacts` (browser inserts now impossible, not just discouraged). Inbound webhook ingestion never routed through these paths. | `src/app/api/contacts/**`, `src/lib/contacts/server-create.ts`, `064_direct_insert_lockdown.sql`; unit tests (route + bulk-create incl. deny-writes-nothing); staging harness §064 checks (member INSERT rejected, SELECT/UPDATE preserved, cross-tenant INSERT rejected) |
| R2 | **Client-side broadcast/campaign INSERT bypassed `broadcasts.monthly`** (wizard + draft page inserted via browser) | Campaign creation now via `POST /api/broadcasts/campaigns`: validates recipients belong to the account (400 otherwise), dedupes contacts, gates `broadcasts.monthly` (campaign unit) then `messages.outbound.monthly` (recipient count), persists atomically via the existing service-role-only `create_broadcast_with_recipients` RPC, writes display metadata post-commit (non-fatal). Drafts via `POST /api/broadcasts/drafts` (never consume units). 064 drops direct INSERT on `broadcasts` + splits `broadcast_recipients` into SELECT (unchanged) + UPDATE/DELETE (members) — INSERT removed. Browser send loop still UPDATEs recipient rows (policy preserved). | `src/app/api/broadcasts/**` + tests; `use-broadcast-sending.ts` rewritten to call the routes; `new/page.tsx` draft path; staging + acceptance harnesses §064 checks |
| R3 | **No broadcast campaign-level usage metering** | Campaign-level `broadcasts.monthly` meter with idempotency key `campaign:{broadcast_id}` fires exactly once per launched dashboard campaign; the public v1 route already metered with `v1-broadcast-campaign:{id}` (kept distinct). Message units meter on actual sends as before. | `campaigns/route.test.ts` (asserts meter called exactly once with the key; deny paths meter nothing); `v1/broadcasts/route.test.ts` (new — proves both v1 meters, incl. `after()` delivery meter) |
| R4 | **`/api/saas/check` lacked rate limiting** (auth already enforced via `requireRole('viewer')` → 401 unauthenticated) | Added `RATE_LIMITS.saasCheck` (30/min per user+account, in-memory) with RFC-6585-style `rateLimitResponse` (Retry-After + X-RateLimit-*). | `src/app/api/saas/check/route.ts`, `rate-limit.ts`, `route.test.ts` (30 ok → 429; cross-account isolation; 401 passthrough; unknown key 400) |
| R5 | **Migration 063 never validated against existing data** | New `supabase/ci/verify-phase03-staging.mjs`: applies all migrations except 063/064 → seeds two legacy orgs (3+1 contacts with messy/normalized phones, in-flight broadcast, recipients in sent/delivered/failed states) → applies 063 then 064 → **27/27 checks pass**: legacy rows intact (ids/counts/per-org split), catalogue seeds alongside existing orgs, INSERT lockdown holds, member UPDATE preserved, scoped transition-override lifecycle (grant w/ expiry+audit → duplicate-active rejected → revoke → re-grant), fixture trial starts for legacy orgs, usage idempotency, cross-tenant reads closed. Also fixed the main harness to apply 064: **70/70**. | `verify-phase03.mjs` (70/70), `verify-phase03-staging.mjs` (27/27) |
| R6 | **RLS + cross-tenant isolation incomplete** | Extended matrix: direct-INSERT denial for members (all 3 tables), cross-tenant smuggle attempts (insert org B row into org A's scope → 42501), org B UPDATE of org A recipient rows touches 0 rows and leaves the row unchanged, org B cannot read org A overrides/counters, member read/update budgets preserved, service-role bypass verified. | harnesses above |
| R7 | **Interrupted build never validated** | Re-attempted twice under supervision (see §5). **Still NOT VALIDATED** — build cannot complete in this sandbox; do not interpret the app as build-verified. | §5 |
| R8 | **Secrets risk in the change set** | Full scan of all 62 changed/untracked paths: no credentials. Only local embedded-PG scratch creds (`postgres/postgres` @ 127.0.0.1) identical to the pre-existing committed Phase 02 harness pattern; `.gitignore` now excludes `supabase/ci/.phase0*-pg-data-*/`. Local commits only — nothing pushed. | §4 |

## 3. Second review of commercial constraints (unchanged, binding)

- **No blanket unlimited transition entitlement.** The mechanism for existing orgs is `entitlement_overrides`: explicitly scoped per entitlement key, `reason` required, `created_by` audited, `expires_at` supported, one active override per key (unique-active index), revoke supported (`revoked_at`/`revoked_by`) and tested. The staging harness exercises exactly this flow. **No transition entitlement has been granted to any real org — D1 remains a human decision.**
- **Fixture plans are not commercial plans.** `is_fixture=true`, $0 prices, `fixture_*` keys, `fixture_default` trial — unchanged. Development fixtures must not be presented as approved commercial plans.
- **Trials remain disabled by default.** Only the fixture trial exists; `sweep_expired_trials` exists for ops; no auto-enroll.
- **One completed AI generation remains the provisional credit unit** (`ai.credits.monthly` = generations); metering unchanged this phase.
- **No payment provider integration of any kind.** `plan_prices` hold zero-amount fixtures only.
- **Default-deny everywhere.** Unresolvable entitlements deny. Inbound WhatsApp webhooks are never gated (asserted at schema level: no entitlement column on `whatsapp_webhook_events`).
- **No production migration, no production config, no deployment, no push, no Phase 04.**

## 4. Commits (local, review-split, nothing pushed)

| SHA | Contents | Files |
|---|---|---|
| `d5def2e` | 063 + 064 migrations; verify-phase03.mjs (70/70); verify-phase03-staging.mjs (27/27); .gitignore scratch-dir ignore | 5 |
| `936fca6` | SaaS domain: resolver/guards/meter, server-create (contacts), send-path wiring, resolve-conversation→guarded path, rate-limit bucket, v1 respond | 36 |
| `337c35f` | Gated routes (contacts/import/campaigns/drafts), `/api/saas/check` rate limit, admin console + Billing tab + `/admin` middleware fix, client call-site migration, metering tests | 66 |
| `c5ede1f` | Docs (15 + implementation + plan) | 17 |

No secrets were committed (scan in R8). `git log` shows Phase 02 (`42b6848`) as the parent — linear history.

## 5. Build validation — actual outcome (task 11)

Two supervised attempts on 2026-11-30, both failed for **environmental** reasons, not code:

1. Default config (`experimental.cpus: 4`): `npx next build` progressed to `Creating an optimized production build ...`, then the kernel OOM-killed it — exit code **137** (`Killed`) after ~6 minutes, no compiler diagnostics emitted.
2. Serialized config (`cpus: 1`, temporary, reverted afterwards — `next.config.ts` is unchanged from HEAD~4): build sat in the compile phase while the sandbox (≈2 GB RAM, 2 CPUs) became unresponsive (even `ps` timed out); stopped manually after ~15 minutes without reaching code completion.

**Outcome: build NOT validated.** The last known state of a full compile remains "unknown"; the interrupted-build precedent from before remediation stands. What IS validated: `npx tsc --noEmit` (clean), eslint (0 errors; 3 pre-existing warnings: unused `Badge`, exhaustive-deps, unused `options`), vitest **173 files / 2,256 tests, 0 failures**, both scratch-PG harnesses (**70/70** and **27/27**). A green `next build` must be produced on the deployment target/CI (≥4 GB RAM recommended) before any release.

## 6. Test evidence summary

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npx eslint` (44 changed code files) | 0 errors, 3 pre-existing warnings (unchanged from Phase 03 baseline) |
| `npx vitest run --reporter=tap` | **173 files / 2,256 tests, 0 failures** (was 166/1,774 before remediation; +7 files incl. new route & module tests) |
| `node supabase/ci/verify-phase03.mjs` | **70/70** (was 57/57; +13 for 064 policy semantics, service-role paths, cross-tenant INSERT denial) |
| `node supabase/ci/verify-phase03-staging.mjs` | **27/27** (new; see R5) |
| `next build` | **NOT VALIDATED** (2 failed attempts, sandbox OOM; §5) |
| Hosted/staging Postgres application of 063/064 | NOT PERFORMED (no credentials, by design) — scratch embedded PG only |
| — UPDATE (acceptance prep, 2026-11-30) | **Hosted staging rehearsal PERFORMED** — all 63 migrations + 063/064/065 applied to isolated project `nexora-phase03-staging` with legacy fixture seeded BEFORE 063; legacy data intact; RLS/authorization battery passed with real GoTrue JWTs + service role. See `docs/phase-03/17-final-acceptance-package.md`. |

## 7. Remaining limitations & caveats

- **Build unverified** (§5). Type-safe, unit-tested, engine-tested — but never compiled for production in this program.
- **Scratch-PG ≠ hosted Supabase.** RLS is emulated with `SET ROLE` + `current_setting('nexora.test_uid')`; PostgREST-specific behavior (error shapes, generated-column exposure under the API, advisory-lock edge cases) is unverified. A hosted staging rehearsal is a required pre-production gate item.
  - **UPDATE (acceptance prep, 2026-11-30): RESOLVED.** A hosted rehearsal was executed on the isolated staging project (`nexora-phase03-staging`, project ref `lmouhltbvcnowxccycfc`): full migration chain applied, legacy fixture seeded before 063, data verified byte-identical after 063+064+065, and the RLS/tenant-isolation/authorization matrix re-run with **real GoTrue password-grant JWTs via PostgREST** (not emulation) plus service-role calls — including the 064 INSERT lockdown (403/42501), cross-tenant reads/writes ([]), service-only RPCs (42501), shared `check_rate_limit` budget across instances, and the override lifecycle. See `docs/phase-03/17-final-acceptance-package.md` §5–§7.
- **No transition entitlements granted.** Existing orgs (no subscription) are in the default-deny state: every gated action (contact create, broadcast launch, outbound send, API call, AI, automations) is refused until D1 is decided and either (a) scoped, audited, expiring overrides are granted per org, or (b) subscriptions/plans are assigned. Deliberately not decided here.
- **Override expiry semantics.** The unique-active override index (`WHERE revoked_at IS NULL`) does not exclude *expired* rows (index predicates can't use `now()`). An expired-but-not-revoked override still occupies the (org, key) slot; the admin console's revoke path frees it (tested). **Operational requirement: the approved expiry policy must be paired with a revoke/sweep procedure** (e.g., cron calling the admin revoke, or including revocation in the expiry policy).
- **Rate limiter is per-process.** `saasCheck` (and all existing buckets) are in-memory fixed-window — correct for a single instance; a multi-instance deploy needs the Redis swap already documented in `rate-limit.ts`.
  - **UPDATE (acceptance prep, `f53c712`): resolved.** The limiter is now shared/distributed via Postgres (`rate_limit_buckets` + `check_rate_limit()`, migration 065, atomic `INSERT ... ON CONFLICT`, 20-way concurrency probe admits exactly the configured budget). Per-process memory remains only as a degraded fallback when the service role is unavailable; RPC failure is logged and throttled locally, never silently fail-open. See `docs/phase-03/17-final-acceptance-package.md` §3.
- **Wizard send loop remains browser-driven.** Mid-run Meta 403s stop the send (unsent rows stay `pending`; user can Resume after upgrade/reset). A durable queue is the complete fix (pre-existing follow-up).
- **Campaign metering idempotency.** `campaign:{broadcast_id}` / `v1-broadcast-campaign:{broadcast_id}` keys make retries safe; the meter is fail-open (telemetry never blocks the send) — under-count is possible if the process dies between RPC and meter; acceptable and documented.
- **Non-atomic display metadata.** The follow-up UPDATE of `template_variables`/`audience_filter` after the RPC is best-effort (logged on failure); campaign exists with correct recipients regardless.
- **064 is one-way for direct REST clients.** Any third-party/automation holding only a user JWT can no longer INSERT contacts/broadcasts directly (by design — service-role routes only). Document in release notes.
- **`/api/saas/check` remains fail-OPEN in the UI** (pre-flight disables UI on stale answer; enforcement is server-side everywhere now). Residual UX inaccuracy possible under concurrent plan changes — accepted.
- **vitest tap reporter** required (default reporter crashes on failure summaries in this repo).
- **Coverage** not re-measured this phase.

## 8. Outstanding human decisions

| # | Decision | Blocking |
|---|---|---|
| D1 | **Transition entitlement policy for existing orgs**: who receives, which keys, limits, **expiry duration**, revocation sweeper, audit-review cadence. No blanket unlimited; fixtures are not approvals. | Production readiness |
| D2 | Commercial plans/pricing approval (fixture → real catalogue: keys, limits, prices free? enterprise?) | Any external launch |
| D3 | Whether/when trials get enabled (currently disabled; fixture only) | Self-serve onboarding |
| D4 | AI credit unit definition (1 generation provisional — ratify or revise) + metering source (already wired) | AI billing |
| D5 | D8/D9 carryover from pre-remediation gate (legal sign-off on Terms/DPA for the admin console’s data surfaces; data-retention policy for `subscription_history`, `usage_events`, `usage_adjustments`) | Compliance |
| D6 | 064 **deploy sequencing**: migrations and app must deploy together (app tolerates old schema; new 064 policies break any stale client that still writes directly — none ship here) | Deployment |
| D7 | Build validation environment (CI or staging ≥4 GB) + hosted migration rehearsal sign-off | Release |
| D8 | Phase 03 **explicit acceptance** (this report) → only then may Phase 04 be planned | Acceptance |

## 9. Definition of done vs. this report

- [x] All 12 remediation assignment tasks executed; no pushes; no production touches.
- [x] Bypasses closed at DB + service layer; metering added; rate limiting added; staging-equivalent rerun with legacy fixtures; RLS/cross-tenant matrix extended; full validation suite re-run; build attempted under supervision with honest recorded outcome; evidence in this report.
- [ ] **Phase 03 acceptance — NOT granted. Waiting on the human.**

---

*Prepared by the remediation engineer. No production systems were contacted; no credentials touched; no commits pushed.*
