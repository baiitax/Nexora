# 02 — Architecture Inventory

## Stack overview

```
Next.js 16 (App Router, RSC + Route Handlers + Server Actions)
 ├─ React 19 · TypeScript strict · Tailwind 4 · next-intl
 ├─ Supabase (Postgres + Auth + Storage + Realtime) — source of truth
 ├─ Meta WhatsApp Cloud API (graph.facebook.com) — server-side only
 ├─ AI providers: OpenAI · Anthropic · OpenAI-compatible (Ollama/vLLM…)
 └─ Outbound webhooks (signed, SSRF-guarded, retried)
```

No Redis, no external queue, no separate worker fleet today. Durable-ish behaviour is achieved with Postgres tables (`automation_pending_executions`, `pending_message_statuses`) + cron HTTP endpoints + idempotency unique indexes. See 05/07 for the gap vs PRD §23.5.

## Domain library map (`src/lib/`)

| Library | Purpose | NEXORA disposition |
|---|---|---|
| `whatsapp/` (~55 modules + tests) | Meta API client, token encryption (AES-256-GCM, legacy CBC read-only), webhook signature verify (multi-secret, constant-time), media mirror, phone utils/dedup, template lifecycle/validation/status sync, broadcast core + delivery leases + resume, message status state machine, conversation scope, phone health, BSUID identity | **Keep & extend** — becomes the `channels` + `integrations/whatsapp` domains; generalise to N connections (Phase 02) |
| `automations/` | Visual builder tree, engine (triggers, waits, retries), meta-send adapter, cron drain, templates | **Keep & harden**; durability review (Phase 06) |
| `flows/` | Flow builder (nodes/edges), runs, cron | Keep; overlaps PRD automation — plan to merge concepts in Phase 06 |
| `ai/` | Provider-agnostic generate (OpenAI/Anthropic/openai-compatible w/ SSRF private-host block), embeddings, chunking, knowledge retrieval (PG FTS + optional pgvector), auto-reply bot w/ per-conversation cap + human handoff, usage metering (`ai_usage_log`), account-status cache, stored encrypted keys | Keep & extend to multi-assistant + autonomy levels (Phase 06) |
| `api-keys/` | Scoped, hashed (SHA-256) API keys, rotation/revocation | Keep (PRD §17.2 satisfied) |
| `api/v1/` | Public REST: contacts, conversations(+messages), broadcasts, me, webhooks, pagination | Keep; expand per PRD §17.1 (Phase 07) |
| `webhooks/` | Outbound delivery: sign, SSRF guard, retries, endpoint mgmt | Keep (PRD §17.4 satisfied) |
| `account/` | Membership context, RPCs (invite/members/transfer), status cache | **Rewrite** to multi-membership (Phase 01) |
| `auth/` | SSR client factories, middleware session refresh | Keep + extend for org context |
| `contacts/` | Dedup (phone normalize), tag events | Keep (PRD §6.4 satisfied) |
| `conversations/` | resolve-conversation, reopen, first-inbound claim | Keep |
| `inbox/`, `dashboard/`, `pipelines/`, `notifications/`, `quick-replies/`, `settings/`, `storage/`, `i18n/` | Feature logic | Keep |
| `supabase/` | Browser/server clients, paged query helper | Keep |

## Route surface (`src/app/api/`, representative)

- `whatsapp/webhook` — GET verify (accepts any account's saved verify token), POST inbound (HMAC verify → route by `phone_number_id` → `after()` processing)
- `whatsapp/send`, `react`, `media/[mediaId]`, `config(+verify-registration)`, `health`, `templates(+submit/sync/[id])`, `broadcast(+[id](+resume))`
- `automations/engine`, `automations/cron` · `flows/cron` · `flows/[id]/(activate|runs)`
- `ai/(config|draft|autoreply|knowledge|knowledge/reindex|playground|test|usage)`
- `account/(members|transfer-ownership|invitations|api-keys)` · `invitations/[token](redeem|peek)`
- `v1/*` public API (API-key auth, service-role lookup)

App pages: `(dashboard)/{dashboard,inbox,contacts,pipelines,automations,broadcasts,flows,agents,notifications,settings}` and `(auth)/*`, `/join/[token]`.

## Frontend conventions

- RSC-first; client components only where interactivity requires (composer, kanban dnd-kit, xyflow builder).
- `@dnd-kit/*` for Kanban; `@xyflow/react` + `@dagrejs/dagre` for automation/flows graphs; `recharts` + `tremor` for analytics; `opus-recorder` for voice notes; `sonner` toasts; `lucide-react` icons.
- CSP is **Report-Only** today (see `next.config.ts`); HSTS/nosniff/DENY/referrer/permissions-policy enforced. PRD §19.6 (WCAG 2.2 AA) needs an a11y audit pass in Phase 08.

## MCP server (`mcp-server/`)

Standalone Node package exposing CRM read (default) + opt-in writes to MCP clients (Claude/Cursor). Uses a `wacrm_pat_…`-style token against the public API. NEXORA: rename surface to `nexora` tools, keep read-only default + explicit write permission model (PRD §17.5). Phase 07.

## What this means for NEXORA

The codebase is a **modular monolith by feature folder** — already close to the PRD §24.3 target (`identity / organizations / crm / inbox / channels / …`). We do **not** restructure into `src/modules/*` wholesale (high risk, zero product value); we (a) document the mapping, (b) introduce new domains as `src/modules/*` for greenfield work (billing, platform-admin) while leaving existing `src/lib|app` in place, and (c) rename route groups/branding in the Phase 01 commit.

## Build-time gotchas inherited

- `ENCRYPTION_KEY` and `META_APP_SECRET` are read at module load → builds require dummy values (CI does this).
- Lazy service-role client pattern in webhook route avoids build-time crashes without env.
- `engines.node >=22.12` — CI uses Node 22; local sandboxes on Node 20 must provision Node 22 (see `01-build-and-repo-state.md`).
