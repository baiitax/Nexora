# Phase 00 — Baseline Audit Package (NEXORA / WACRM)

**Date:** 2026-11-29
**Prepared by:** NEXORA Engineering
**Subject repository:** `https://github.com/ArnasDon/wacrm` v0.8.0 (MIT)
**Local fork:** `/home/user/nexora` (remote renamed `origin` → `upstream`; upstream must remain untouched)
**Verdict:** **GO — adopt WACRM as the NEXORA technical foundation**, subject to the Phase 01 tenancy re-architecture and the risk register in `07-risks-and-migration-plan.md`.

## How to read this package

| File | Contents |
|---|---|
| `01-build-and-repo-state.md` | Repo shape, toolchain, verification results (lint/typecheck/tests/build) |
| `02-architecture-inventory.md` | Stack, module map, routes, libraries, i18n, MCP |
| `03-database-inventory.md` | 60 migrations, 40 tables, 164 RLS policies, 41 functions, storage |
| `04-security-and-tenancy-audit.md` | Auth, RLS model, encryption, webhooks, known holes & fixes |
| `05-whatsapp-integration-audit.md` | Meta integration, multi-WABA findings, PRD §8.9 answer |
| `06-prd-gap-analysis.md` | Module-by-module: PRD requirement vs WACRM reality |
| `07-risks-and-migration-plan.md` | Risk register, Phase 01 plan, recalibrated roadmap |

## Executive summary

WACRM is a mature, security-conscious, MIT-licensed Next.js 16 + Supabase CRM with ~7,400 lines of battle-tested SQL (incl. hard-won tenant-isolation fixes), 1,728 passing unit/integration tests, CSP/HSTS/security headers, AES-256-GCM credential encryption, HMAC-verified webhooks, a scoped public API and an MCP server. It **already implements organisation-scoped multi-user accounts** (`owner/admin/agent/viewer`), which materially de-risks Phase 01.

However, WACRM is architected as **single-membership, one-WhatsApp-number-per-organisation** software. The NEXORA PRD requires the inverse on both axes: **one user → many organisations**, and **one organisation → many WhatsApp connections**. Neither can be retrofitted with configuration; both are structural migrations of the tenancy backbone (RLS + `profiles.account_id` + every `account_id`-scoped policy). The PRD's own instinct is correct: audit first (this package), then Phase 01.

### Verified verification results (2026-11-29)

- `npm install` — OK (697 packages; Node 20 rejected by engines → Node 22.12.0 toolchain provisioned at `~/.tools/node22`)
- `tsc --noEmit` — **PASS**, zero errors
- `eslint` — **0 errors**, 40 warnings (non-blocking)
- `vitest run` — **PASS**, 160 files / **1,728 tests**
- `next build` — **NOT COMPLETED** (sandbox: 2 GB RAM, no swap; Turbopack OOM-killed; load spiked to 9.3). CI (`.github/workflows/ci.yml`) runs lint+typecheck+test+build on `ubuntu-latest` and is the authoritative build check. See Risk R-12.

### Headline gaps vs PRD (detail in `06-prd-gap-analysis.md`)

1. Single-membership tenancy → multi-organisation membership (PRD §4.3) — **structural**
2. One WhatsApp number per org → multiple connections (PRD §8.1) — **structural**
3. Coarse 4-role enum → granular permissions + custom roles + departments (PRD §4.2–4.4) — **structural**
4. No SaaS control plane: no plans, entitlements, subscriptions, billing, usage metering enforcement (PRD §15–16) — **greenfield**
5. No platform admin plane (PRD §16), no audit logs, no support-access grants (PRD §4.1) — **greenfield**
6. Campaigns ≈ broadcasts (needs approval flow, suppression/opt-out, consent enforcement) — **extension**
7. AI exists (BYO key, KB, auto-reply) but lacks autonomy levels, multi-assistant management, budgets (PRD §12) — **extension**
8. Inbound WhatsApp processed in-request via `after()` (maxDuration 60), not a durable queue (PRD §8.5, §23.5) — **architectural change**
9. Locales en/ko/pt/es → en/ar (RTL)/ha (PRD §18) — **feature work**
10. Nx/billing/currency/cross-currency forecast, tasks/activities module, contacts lifecycle, dedup exists (PRD §6) — **mixed**

### Recommended disposition

Proceed with the PRD roadmap. Do **not** attempt a big-bang rewrite. Sequence: Phase 01 tenancy → Phase 02 multi-connection WhatsApp → Phase 03/04 control plane + billing → Phase 05 CRM/departments → Phase 06 automation/AI → Phase 07 API → Phase 08 UX/localisation → Phase 09 acceptance. Recalibrated estimates in `07-risks-and-migration-plan.md` §4.
