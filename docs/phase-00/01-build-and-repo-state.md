# 01 — Repository & Build State

## Identity

- Upstream: `ArnasDon/wacrm`, tag-equivalent `v0.8.0` (`package.json`), MIT License, © Arnas Donauskas. Fork retains LICENSE and copyright notices; NEXORA is a derivative work and must keep the MIT attribution.
- Working copy: `/home/user/nexora`, shallow clone at `6dbeb5b` ("Merge pull request #695 from opastorello/feat/i18n-es"). Remote renamed to `upstream` to prevent accidental pushes to the original project. NEXORA's own remote will be attached when the independent NEXORA repository is created (requires GitHub connector or manual step — not done; see Gap G-0).
- Size: 652 files, ~9 MB (excluding `node_modules`).

## Toolchain

| Item | Requirement / actual |
|---|---|
| Node | `>=22.12.0` required; sandbox ships Node 20.20.2 → Node **22.12.0** provisioned at `~/.tools/node22` for all NEXORA work |
| Package manager | npm 10.9.9 (lockfile committed) |
| Framework | Next.js **16.3.8** (App Router, Turbopack default), React **19.2.4** |
| Language | TypeScript ^6 (strict) |
| Styling | Tailwind CSS ^4 via `@tailwindcss/postcss` |
| i18n | next-intl ^4.14.9 (`messages/en.json`, `ko`, `pt`, `es`) |
| Tests | vitest ^5.1.0 |
| DB | Supabase Postgres (migrations in `supabase/migrations/`) |

`AGENTS.md` warns: "This is NOT the Next.js you know… read `node_modules/next/dist/docs/`" — Next 16 has breaking changes (e.g., `middleware` file convention deprecated in favour of `proxy`, Edge Runtime deprecated). All NEXORA code must be written against installed Next 16 docs, not training-data Next.js.

## Verification results (2026-11-29, this machine)

| Check | Result | Notes |
|---|---|---|
| `npm install` | ✅ PASS | 697 packages in 22s |
| `npm run typecheck` (`tsc --noEmit`) | ✅ PASS | 0 errors |
| `npm run lint` (`eslint`) | ✅ PASS* | 0 errors, **40 warnings** (mostly `no-img-element`/hook deps; one `middleware` unused var; one `no-location-assign-relative-destination`) |
| `npm test` (`vitest run`) | ✅ PASS | **160 files / 1,728 tests passed** (~35s) |
| `npm run build` | ❌ BLOCKED-ENV | OOM-killed by sandbox (2 GB RAM, 0 swap) during "Creating an optimized production build"; `cpus:4` in `next.config.ts`; not a code defect. CI runs the build on GitHub-hosted runners and is green on `main` per the repo's badge |
| `supabase/ci/verify-schema.sql` | ℹ️ Not executed | Requires a live/local Supabase; scheduled for Phase 01 (schema parity check after migrations are applied locally via Supabase CLI) |

## CI

`.github/workflows/ci.yml`: on PRs/pushes to `main` → install, lint, typecheck, test, **build** with dummy env (`NEXT_PUBLIC_SUPABASE_URL`, anon key, `ENCRYPTION_KEY`, `META_APP_SECRET`). Also `migrations.yml` (schema CI). NEXORA must keep this pipeline green from the first commit of the fork.

## Environment variables (from `.env.local.example`)

Required: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (server-only, bypasses RLS — webhook, automation engine, /api/v1 key auth), `ENCRYPTION_KEY` (64-hex AES-256-GCM), `META_APP_SECRET` (comma-separated list allowed).
Recommended/optional: `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_LOCALE` (en|ko|pt|es), `ALLOWED_INVITE_HOSTS`, `AUTOMATION_CRON_SECRET`, `META_APP_ID` (single value — see 05), `WHATSAPP_TEMPLATES_DRY_RUN`, `AI_REQUEST_TIMEOUT_MS`, `AI_CONTEXT_MESSAGE_LIMIT`, `AI_PROVIDER_ALLOWED_PRIVATE_HOSTS`.

Note: **no** Next/Vercel-specific coupling. Vercel hosting is viable (PRD §23.6); persistent workers (automation cron drain, campaign sends, AI processing) must live outside serverless (PRD §23.5) — WACRM currently uses `/api/automations/cron` + `/api/flows/cron` pinger endpoints with shared-secret auth, which is the same pattern Vercel cron supports, but it is not a durable queue.

## Storage layout (repo)

- `src/app/(auth)` — login/signup/forgot/reset
- `src/app/(dashboard)` — agents, automations (+`[id]`, edit, logs, new), broadcasts (+`[id]`, new), contacts, dashboard, flows, inbox, notifications, pipelines, settings
- `src/app/api/**` — 60+ route handlers: `account/*` (api-keys, invitations, members, transfer-ownership), `ai/*`, `automations/*` (cron, engine), `contacts/*`, `flows/*`, `invitations/*`, `quick-replies/*`, `v1/*` (public API), `whatsapp/*`
- `src/components/**` — feature components incl. `automations` (visual builder on `@xyflow/react`), `pipelines` (Kanban, `@dnd-kit`), `inbox`, `tremor` charts
- `src/lib/**` — domain libraries (see 02)
- `supabase/migrations/001…060` (50 & 56 absent upstream), `supabase/ci/verify-schema.sql`, `supabase/config.toml`
- `mcp-server/` — standalone MCP server (own `package.json`; read-only default, opt-in writes; see `docs/mcp.md`)
- `docs/` — auth-emails, docker, mcp, multi-waba, public-api, whatsapp-connection-troubleshooting

## Fork hygiene decisions

1. `upstream` remote preserved for selective syncing; NEXORA never pushes to it.
2. `docs/phase-00/` added in this branch; no product code modified yet.
3. `package.json` name kept as `wacrm` **for now** only to minimise diff noise; rename to `nexora` as part of the Phase 01 rebrand commit, with CHANGELOG "NEXORA 1.0.0-prep" entry.
4. `.env.local.example` will gain NEXORA-specific vars in Phase 03+ (billing providers) and Phase 08 (`NEXT_PUBLIC_APP_LOCALE=ar|ha`).
