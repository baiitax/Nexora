# Phase 03 — Final Acceptance Package (Preparation)

**Date:** 2026-11-30 (UTC; sandbox clock)
**Prepared by:** acceptance-preparation run (automated, supervised)
**Status:** **ACCEPTANCE NOT GRANTED.** Nothing in this document constitutes Phase 03 acceptance. Phase 03 acceptance requires explicit human approval (decision D8). Phase 04 has **not** been started. Nothing has been pushed, deployed, or applied to production.

**Constraints that remain binding (unchanged):** D1 unresolved — no transition entitlements are granted or decided; no blanket unlimited access; no trial-default activation in production; no payment processing; fixtures are not commercial approvals; local commits stay local.

This package supersedes nothing; it is the evidence companion to `16-exit-gate-remediation-report.md` (which it references and extends). All prior remediation evidence remains valid.

---

## 1. Executive summary

| Item | Result |
|---|---|
| Commit chain integrity (task 1) | ✔ verified (§2) |
| Distributed rate limiting (task 2) | ✔ implemented + validated (§3) |
| Isolated hosted staging (task 3) | ✔ `nexora-phase03-staging`, created, nothing existing touched (§4) |
| Apply migrations to staging (task 4) | ✔ all 63 migrations applied (001–062 baseline → fixture seed → **063** → **064** → **065**) (§5) |
| Migration compatibility w/ existing data (task 5) | ✔ legacy fixture byte-identical after 063+064+065 (§5) |
| RLS / tenant-isolation / authz acceptance (task 6) | ✔ passed on hosted staging with **real GoTrue JWTs** (§6) |
| Functional: contacts, imports, broadcasts, metering, entitlements (task 7) | ✔ passed (fixture trial explicitly started & documented) (§7) |
| Transition-override lifecycle (task 8) | ✔ creation/expiry/revoke/slot-release verified (§8) |
| Production build (task 9) | ✘ **NOT VALIDATED** — sandbox OOM (~2 GB); Vercel connector access denied. Requires supervised/CI environment ≥4 GB (§9) |
| Typecheck + lint + tests (task 10) | ✔ tsc clean · eslint 0 errors · vitest 173 files / 2,256 tests / 0 failures (§10) |
| Final package + STOP for approval (task 11) | ✔ this document (§11) — **acceptance withheld pending D8** |

**Blocking gap:** the production build. Everything else in the acceptance checklist has hosted evidence.

---

## 2. Commit chain & repository state (task 1)

- Branch `main`, parent `42b6848` (Phase 02) — remediation chain `d5def2e` → `936fca6` → `337c35f` → `c5ede1f` → `f0999e4` — then acceptance-prep commit `f53c712` (distributed rate limiter, this run).
- 6 commits ahead of Phase 02, linear history (`git rev-list --count 42b6848..HEAD` = 6), worktree clean at time of report.
- Nothing pushed anywhere; no remotes configured in this workspace clone; `git remote -v` shows no `origin/main`.
- `node_modules` was removed by the environment during this session (not by this run) and restored via `npm ci --no-audit --no-fund` against the committed lockfile (714 packages, ~24 s). Only after restoration were tsc/eslint/vitest/harness runs below executed.

---

## 3. Task 2 — Distributed rate limiting (RESOLVED)

**Problem:** the limiter (`src/lib/rate-limit.ts`) was per-process in-memory; on any multi-instance deployment (serverless fan-out, rolling deploys) limits were unenforced globally.

**Implementation (commit `f53c712`):**
- New migration `supabase/migrations/065_distributed_rate_limit.sql`:
  - `public.rate_limit_buckets` (PK `key`, `(window_start, count)`, RLS enabled, **no policies** — direct access denied for all), grants: `service_role` only.
  - `public.check_rate_limit(p_key text, p_limit int, p_window_ms int)` — SECURITY DEFINER; one atomic `INSERT ... ON CONFLICT` (row lock serializes concurrent hits); input validation; opportunistic stale-bucket cleanup (~1% of calls); returns `(allowed, remaining, reset_at)`; EXECUTE granted to `service_role` only (PUBLIC/anon/authenticated explicitly revoked).
- `src/lib/rate-limit.ts`: `checkRateLimit` is now **async**; distributed via the service-role RPC whenever available; per-process memory bucket only as a logged, throttled degraded fallback (never silently fail-open). RFC-6585-style `rateLimitResponse` unchanged.
- All **115 call sites** across routes/libs migrated to `await checkRateLimit(...)` (codemod + compiler-verified).
- `docs/public-api.md` rate-limit note updated.

**Evidence:**
| Check | Result |
|---|---|
| `node supabase/ci/verify-phase03.mjs` (scratch embedded PG; 065 applied after 063/064) | **84/84** (was 70/70) — incl. budget exhaustion, `reset_at`, window roll at ≥100 ms, input validation (p_limit<1, empty key), authenticated cannot EXECUTE / cannot read/write `rate_limit_buckets`, service_role can EXECUTE, **20 parallel calls at limit 10 → exactly 10 admitted** |
| `node supabase/ci/verify-phase03-staging.mjs` (populated-DB rehearsal) | **30/30** (was 27/27) — 065 applies on top of legacy data; member denied; service path functional |
| `npx tsc --noEmit` | clean |
| `npx vitest run --reporter=tap` | **173 files / 2,256 tests / 0 failures** |
| eslint on changed files | 0 errors (module clean of warnings) |

**Trade-offs recorded:** fixed window (not sliding/token bucket); one DB round trip per guarded call (only guarded routes pay); `guardMonthly`'s 4th argument / meter idempotency remain type-level/mock-verified at unit level but are now runtime-verified on hosted staging via §7; expired-but-unrevoked overrides still hold their `(org, key)` slot — see §8 and §13 (operational revoke sweep remains required).

---

## 4. Task 3 — Isolated hosted Supabase staging

- **Project:** `nexora-phase03-staging` · **ref** `lmouhltbvcnowxccycfc` · **region** us-east-1 · **plan** free · created 2026-11-30T12:49:58Z · status ACTIVE_HEALTHY (auth GoTrue v2.199.0, db, rest, pooler all healthy; PostgreSQL 17.12).
- **Isolation guarantee:** no existing project was modified, paused, or read beyond listing. Existing org projects (`supabase-cobalt-park` (ACTIVE), `supabase-almond-magnet`, `koriepay_app`, `pluck-erp-dev`, `lumi-phase1-dev`, `pluck-erp-v2-dev`, `kwari-pos-manager-test`) were only enumerated to choose a new isolated name/ref. No data, schema, keys, or config of any pre-existing project was changed.
- **Credentials:** DB password + anon/service-role JWTs + test-user passwords stored under `/home/user/.nexora-staging/` (mode 0600, outside the git repo, never committed). The transient SQL-applier edge function `sql-exec-tmp` and its `SQL_EXEC_SECRET` were created for the migration run and **deleted immediately afterwards** (function deleted 2026-11-30; secret deleted). `supabase/ci/apply-via-function.sh` documents how to recreate it for future rehearsals.
- **Staging URL:** `https://lmouhltbvcnowxccycfc.supabase.co` (isolated).
- **2026-11-30 note:** direct DB host is unreachable from this sandbox (IPv6-only); the connection pooler rejected the tenant before signup; all remote SQL was therefore applied through the transient function over HTTPS and verified via the Supabase connector (`execute_query`) + PostgREST. This is documented here so future rehearsals know the network path.

**Migration-history caveat:** migrations were applied out-of-band (raw SQL), so `supabase_migrations.schema_migrations` is **empty** on staging (`list_migrations` → `[]`). The release procedure for any other environment must apply `001…065` in filename order explicitly; do not assume CLI-tracked history.

---

## 5. Tasks 4–5 — Migration application & compatibility on hosted staging

**Procedure (exact order):**
1. Applied `001`–`062` in filename order (all OK; `030_ai_knowledge.sql` applied against the **real** pgvector extension — no shim needed; hosted reports `vector` available).
2. Created two staging users via the **GoTrue admin API** (`staging-a@example.invalid`, `staging-b@example.invalid`) — the real signup flow ran: `001`/`017` triggers provisioned profiles + personal orgs + `account_memberships` (org A `f9bb56ae-aeea-4cfb-98fd-ebf30ca43d76`, org B `8cb1803e-daa3-452d-a001-36fec4503684`), verified in §6.
3. Seeded the **legacy pre-063 fixture** (mirrors `verify-phase03-staging.mjs`): org A — 3 contacts (one messy `'+234 801 111 1001'`, one clean E.164 w/ company+email, one `+14155550123`); org B — 1 contact; org A — in-flight broadcast `10000000-0000-4000-8000-000000000010` (`status='sending'`, 3 recipients: sent/delivered/failed). Trigger-derived aggregates confirmed: `sent_count=2, delivered_count=1, failed_count=1`.
4. Applied **`063_saas_control_plane.sql`** → OK.
5. Applied **`064_direct_insert_lockdown.sql`** → OK.
6. Applied **`065_distributed_rate_limit.sql`** → OK.

**Compatibility verdict (task 5): PASS — existing data intact after 063+064+065, byte-identical to the pre-migration snapshot:**

| Assertion | Pre-063 | Post-063/064/065 |
|---|---|---|
| contacts total / org A / org B | 4 / 3 / 1 | **4 / 3 / 1** |
| Contact ids `…0001…0004` | present | **present** |
| Broadcast id, status=`sending` | `…0010` | **`…0010`, sending** |
| Total / sent / delivered / failed recipients | 3 / 2 / 1 / 1 | **3 / 2 / 1 / 1** |
| Recipient mix | sent 1, delivered 1, failed 1 | **identical** (the `sent` row was temporarily PATCHed to `read` by probe 6.6 and restored to `sent` afterwards) |

**063 catalogue on hosted (fresh install alongside legacy orgs):** `entitlement_definitions` = 11 · fixture plans = 3 · `plan_entitlements` = 33 · active fixture prices = 3, `sum(amount_minor)` = **0** (placeholders, not commercial offers) · default trial policies = 1 (`fixture_default`).

**Schema health:** 58 public tables; RLS `relrowsecurity=true` on plans, contacts, broadcasts, broadcast_recipients, entitlement_overrides, usage_counters, subscriptions, trial_history, rate_limit_buckets (spot-checked via `pg_class`).

---

## 6. Task 6 — RLS / tenant isolation / direct-insert / authorization (hosted, real JWTs)

Method: GoTrue password grant → real user access tokens → PostgREST (`/rest/v1/…`) with `apikey=anon`. Service-role probes use the legacy `service_role` JWT. Catalog/ACL verification via `execute_query`.

| # | Probe | Expected | Result |
|---|---|---|---|
| 6.1 | Non-member B reads org A contacts | `[]` | ✔ `[]` (200) |
| 6.2 | Member A reads org B contacts | `[]` | ✔ `[]` (200) |
| 6.3 | Member A direct INSERT contacts | 403 / 42501 | ✔ `403` `42501` RLS |
| 6.4 | Member A direct INSERT broadcasts | 403 / 42501 | ✔ `403` `42501` |
| 6.5 | Member A direct INSERT broadcast_recipients | 403 / 42501 | ✔ `403` `42501` |
| 6.6 | Member A UPDATE recipient status (send loop) | success | ✔ 200, row updated |
| 6.7 | Cross-tenant B UPDATE org A recipient | 0 rows | ✔ `[]` |
| 6.8 | Cross-tenant B UPDATE org A broadcast | 0 rows | ✔ `[]` |
| 6.9 | Member can read fixture plans | 3 rows | ✔ fixture_starter/growth/scale |
| 6.10 | Ordinary user cannot enumerate platform_admins | `[]` | ✔ `[]` |
| 6.11 | Member cannot read rate_limit_buckets | 403 / 42501 | ✔ `403` `42501` permission denied |
| 6.12 | Member cannot EXECUTE check_rate_limit | 403 / 42501 | ✔ `403` `42501` |
| 6.13–15 | Service role check_rate_limit ×3 at limit 2 | allow/allow/deny | ✔ `true`→`true`→`false`, shared budget |
| 6.16 | Member A reads own org overrides (no rows yet) | 200 `[]` | ✔ (row created in §8 → visible then) |
| 6.17 | Member B reads org A overrides | `[]` | ✔ `[]` |
| 6.18 / 6.19 | Org A usage counters: A sees / B sees nothing | 200 / `[]` | ✔ (rows created in §7: A saw 2 rows, B saw `[]`) |
| 6.20 | Member A `is_platform_admin()` | false | ✔ `false` |

**Catalog ACL evidence (`pg_proc.proacl`):** `check_rate_limit` → `{postgres, service_role}` only · `create_broadcast_with_recipients` → `{postgres, service_role}` only · `apply_usage_event`, `transition_subscription`, `start_trial` → granted to all roles **by design** (authorization enforced inside the function — e.g. 8.0 below: EXECUTE allowed for member A, function refused with `platform admin or service role required`).

**RLS policies** unchanged from remediation (063/064 policy packs applied verbatim); 064 removed direct member INSERT on the three write-path tables while preserving member SELECT + UPDATE budgets (send loop proven by 6.6).

---

## 7. Task 7 — Functional tests (hosted)

| # | Probe | Result |
|---|---|---|
| 7.1 | Service path creates contact with messy phone | ✔ 201 (`eb552681-…`, `+234 809 777 0001`) |
| 7.2 | Same normalized phone, same account (import dedup) | ✔ **409 / 23505** `idx_contacts_account_phone_normalized` |
| 7.3 | Same phone, **different** account | ✔ 201 (then row deleted — cleanup) |
| 7.4 | Campaign via service-only `create_broadcast_with_recipients` | ✔ campaign `eeb718e0-a05e-411c-aa75-b604b7d1429f`, 2 recipients (contacts …0002, …0003) |
| 7.5 | Member A calls service-only campaign RPC | ✔ `403 / 42501 permission denied` |
| 7.6a/b | `apply_usage_event` campaign meter, idempotency key `campaign:{broadcast_id}` — first call / replay | ✔ `{quantity:1, replayed:false}` → `{quantity:1, replayed:true}` (counter stays 1) |
| 7.6c/d | Message units meter (`messages.outbound.monthly`, key `send:{broadcast_id}`, qty 2) — first call / replay | ✔ `{quantity:2, replayed:false}` → `{quantity:2, replayed:true}` |
| 7.6e/f | Member A vs member B counter visibility | ✔ A: 2 rows (`broadcasts.monthly`=1, `messages.outbound.monthly`=2) · B: `[]` |
| 7.7a/b | Default-deny posture: `subscriptions` for both orgs / non-fixture plans | ✔ `[]` / `[]` (no commercial plan exists; fixtures only) |
| 7.8a | **Explicit** fixture trial start (`start_trial('fixture_default')` by org A owner) — functional test of the trial path | ✔ 200, subscription `0bc8decc-919f-43ca-a394-754278617f98`, status `trialing`, `source='trial_policy'`, `payment_status='unconfigured'`, ends 2026-12-14 |
| 7.8b | Subscription recorded | ✔ visible via service role |

**Commercial-constraint note on 7.8:** this was an *explicit, isolated-staging fixture* trial started by the test owner — not a production trial-default, not a commercial grant, zero-price fixture plan. The subscription row (`trialing`, fixture plan) remains on the disposable staging project as audit evidence; it grants nothing in production and does not constitute plan/price approval (D1–D4 untouched). If the reviewer wants the staging project returned to pristine default-deny, the row can be deleted on request (it is not deleted unilaterally because trial telemetry is part of the evidence).

**Metering caveat (unchanged, documented):** the app-level meter is fail-open (telemetry never blocks sends); `campaign:{broadcast_id}` / `v1-broadcast-campaign:{broadcast_id}` keys make retries safe. Under-count is possible if the process dies between RPC and meter.

---

## 8. Task 8 — Transition-override creation / expiry / revocation / slot release (hosted)

| # | Probe | Result |
|---|---|---|
| 8.0 | Member A (org owner, NOT platform admin) calls `transition_subscription(…, 'active')` | ✔ `400 P0001` — `platform admin or service role required` |
| 8.1 | Service grants scoped override: `contacts.max=250`, `expires_at=2099-01-01`, reason `hosted acceptance probe`, `created_by=` org A owner | ✔ 201 (`3ebf156b-…`) |
| 8.2 | Member A sees the override | ✔ 200, 1 row |
| 8.3 | Member B sees org A overrides | ✔ `[]` |
| 8.4 | Second **active** override, same (org, key) | ✔ `409 / 23505 entitlement_overrides_one_active` |
| 8.5 | Second override with **past** expiry (`2000-01-01`), unrevoked | ✔ also `409 / 23505` — confirms on hosted the unique-active index does not exclude expired-unrevoked rows (documented limitation) |
| 8.6 | Revoke override #1 (`revoked_at`, `revoked_by`) | ✔ 200, slot marked revoked |
| 8.7 | After revocation, a fresh override (`contacts.max=300`) is granted | ✔ 201 (`71fea522-…`) — **slot released** |
| 8.8 | Ledger for org A | ✔ 2 rows: one revoked (250), one active (300) |
| 8.9 | Revoke override #2 | ✔ 204 |
| 8.10 | Active overrides remaining for org A | ✔ `[]` — zero active overrides persist |

**Operational requirement (unchanged, re-confirmed live):** the approved override-expiry policy must be paired with a revoke/sweep procedure (cron calling admin revoke, or revocation embedded in the expiry policy). The unique-active index cannot exclude expired rows; an expired-unrevoked override blocks the next grant until revoked (proven at 8.5).

---

## 9. Task 9 — Production build: NOT VALIDATED (blocked)

- This sandbox OOM-kills `next build` (~2 GB RAM / 2 CPUs). Two attempts during remediation failed (exit 137 at turbopack compile; then a 1-CPU run starved the whole sandbox). `next.config.ts` was not modified (reverted both times).
- This run: Vercel connector `list_projects` failed with **access denied** (token lacks project read/write scope and/or team scope); per connector guidance the exact call was not retried. No Vercel build, preview, or project settings were attempted. **A deployment of any kind remains outside this task's mandate ("no push, no deploy").**
- Type safety, unit tests, engine tests, and both DB harnesses are green — but **none of this substitutes for a production build.**

**Required to close:** a supervised build on adequate hardware (≥4 GB RAM, ≥2 CPUs), with placeholder build-time public envs and no secrets:
```
NEXT_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co \
NEXT_PUBLIC_SUPABASE_ANON_KEY=placeholder-anon-key \
NEXT_PUBLIC_SITE_URL=http://localhost:3000 \
NEXT_PUBLIC_APP_LOCALE=en \
npx next build
```
(Dockerfile bakes the same placeholders.) Alternatively, CI (GitHub Actions/Buildkite) on any standard runner (`npm ci && npx next build`) closes it; output/exit code and route manifest should be attached to this section. **Until then, release engineering must not treat the app as build-verified.**

---

## 10. Task 10 — Quality gates

| Gate | Result |
|---|---|
| `npx tsc --noEmit` | **clean** |
| `npx eslint src --ext .ts,.tsx` | **0 errors**, 41 warnings — none in changed files (categories: react-hooks/exhaustive-deps, `@next/next/no-img-element`, `window.location.href`, unused vars/imports in pre-existing UI files); the previously scoped "3 pre-existing warnings" baseline refers to the changed-files scope only — stated here for precision |
| `npx vitest run --reporter=tap` | **173 files / 2,256 tests / 0 failures** (exit 0; `grep -cE '^\s+not ok'` = 0) |
| `node supabase/ci/verify-phase03.mjs` | **84/84** (§3) |
| `node supabase/ci/verify-phase03-staging.mjs` | **30/30** (§3) |
| `next build` | **NOT VALIDATED** (§9) |

Secret scan for this run's changes: `apply-via-function.sh` contains the staging project ref only (no secrets; reads the local 0600 secret file). No credentials in any committed path this run.

---

## 11. Task 11 — Evidence index & what acceptance requires

Commit chain (all local, nothing pushed):
`42b6848` (Phase 02) ← `d5def2e` schema+harness ← `936fca6` enforcement domain ← `337c35f` gated routes/UI ← `c5ede1f` docs ← `f0999e4` remediation report ← `f53c712` distributed rate limiter (this run).

Hosted staging (`nexora-phase03-staging` / `lmouhltbvcnowxccycfc`): 001–065 applied; legacy fixture intact; §6 battery; §7 functional; §8 override lifecycle; transient SQL function + secret deleted after use.

**For Phase 03 acceptance to be granted, a human must:**
1. Decide **D7** — provide/authorize an adequate environment to run the §9 build (or formally waive with written rationale).
2. Decide **D1** — transition entitlements for pre-existing orgs (default-deny stands until decided). (D2–D6, D8 as listed in `16-exit-gate-remediation-report.md`.)
3. Explicitly approve **Phase 03 acceptance** (D8) after reviewing this package — acceptance is not self-granted by the implementing agent.
4. Decide fate of the staging project (keep for Phase 04 rehearsal vs pause), and of the disposable fixture trial (§7).
5. Confirm the operational revoke sweep for expired overrides (§8).

---

## 12. Residual risks & known limitations (final list)

1. **Production build unverified** (§9) — single largest blocker.
2. **No build-time validation of env wiring** — build uses baked placeholders; runtime envs must be correct at deploy.
3. **Expired-unrevoked overrides occupy their slot** — sweep required (proven 8.5).
4. **Wizard send loop remains browser-driven** — mid-run Meta 403s stop the loop; resume exists; durable queue is the complete fix (pre-existing).
5. **Campaign meter fail-open** — under-count possible across RPC/meter boundary.
6. **064 is one-way for user-JWT clients** — release-note requirement; service-role routes are the only write path by design.
7. **`/api/saas/check` UI remains fail-open pre-flight** — server-side enforcement is authoritative; accepted.
8. **Staging-only artifacts** — test users, probe contacts, probe campaign `eeb718e0-…`, metered counters (org A), fixture trial `0bc8decc-…`, revoked override rows. Isolated; harmless; listed for transparency.
9. **Migration history untracked** on staging (§4) — future environments must apply `001…065` in order; the two harnesses remain the pre-flight verifier.
10. **Rate limiter:** distributed now, but adds one DB round trip per guarded call and degrades to logged per-process throttling if the RPC errors (by design; never fail-open-silent).
11. **vitest default reporter** crashes on failure summaries in this repo — tap reporter required.
12. **066+ migrations** (if any are authored later) must be added to both harnesses' exclusion lists and the staging runbook.

## 13. Standing confirmations

- No push, no deploy, no production migration, no Phase 04 work occurred or is authorized by this document.
- No production/existing-product database was read or modified; the only hosted resource created is the isolated staging project.
- No commercial decisions were invented or approved (D1 unresolved; fixtures untouched as approvals; no trials enabled for real tenants; no payment processing introduced).
- The transient SQL-applier edge function and secret were destroyed after use; staging holds no standing backdoor.
- **Phase 03 acceptance is withheld awaiting explicit human approval.** The next action after that approval is release-prep for Phase 04 scope — not Phase 04 itself.

*End of acceptance package.*
