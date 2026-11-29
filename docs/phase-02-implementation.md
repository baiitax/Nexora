# Phase 02 — Multi-Connection WhatsApp: Implementation Notes

**Date:** 2026-11-29
**Status:** Code + migration complete and verified locally. Pending: staging Supabase rollout, browser e2e, Phase 02 formal acceptance sign-off.
**Previous:** [Phase 01 — Identity & Multi-Tenancy](./phase-01-implementation.md) · [Phase 00 — Baseline Audit](./phase-00/README.md)
**Detailed docs:** [`docs/phase-02/`](./phase-02/) (01 overview · 02 architecture · 03 migration 062 · 04 webhook durability · 05 resolution paths · 06 security model · 07 UI · 08 verification · 09 deploy & rollback · 10 operations runbook · 11 limitations & next steps)

## What shipped

### Database (`supabase/migrations/062_whatsapp_connections.sql`)

Additive-only. `whatsapp_config` is **not** dropped (see "legacy retirement"
below); every existing config row is mirrored into the new model with
ciphertexts preserved verbatim (same `ENCRYPTION_KEY`), `connected → active`,
everything else → `disconnected`.

1. **`whatsapp_connections`** — one row per (WABA, phone number). Orgs may
   own any number. Per-connection Meta App override (`meta_app_id`,
   `app_secret_encrypted`); NULL means the deployment-level
   `META_APP_ID` / `META_APP_SECRET` apply. Lifecycle state machine
   (`draft → connecting → pending → active → degraded →
   reauthorization_required → disconnected → failed`) with a `CHECK`.
2. **`whatsapp_connection_events`** — append-only lifecycle/audit log.
3. **`whatsapp_webhook_events`** — durable inbound/status/template event
   store, written **before** the webhook is acked. Idempotent on a
   gateway-computed `dedupe_key` (`msg:<wamid>`, `status:<wamid>:<status>:<ts>`,
   `tpl:<field>:<hash>`, else `evt:<sha256(payload)>`). Processing state
   machine `pending → processing → processed | failed → dead`.
4. **`whatsapp_connection_health`** — latest diagnostics snapshot per connection.
5. **`whatsapp_connections_safe`** — member-readable projection: identity +
   lifecycle, **no ciphertext columns**.
6. **`conversations.connection_id` / `messages.connection_id`** — nullable FKs
   (`ON DELETE SET NULL`), backfilled from the legacy mirror with ids
   preserved (no conversation/message churn).

### Application layer

| Artifact | Change |
|---|---|
| `src/lib/whatsapp/connections.ts` | **New.** Connection model: service-role credential reads (`secretsReader`), `resolveOutboundConnection` (conversation → live org connection → legacy config), `resolveInboundConnection` (by `phone_number_id`), `hasAnyConnection`, `getConnectionAppSecrets`, `recordConnectionEvent`, lifecycle/error/health classifiers (library), GCM secret encrypt helper. Never throws for "not found"; decrypt failures propagate by design (or degrade with a logged warning on the outbound list path). |
| `src/lib/whatsapp/webhook-events.ts` | **New.** Persist-before-ack pipeline: `buildWebhookEventDrafts`, `persistWebhookEvents` (ON CONFLICT DO NOTHING), `claimEvent` / `markEventProcessed` / `markEventFailed` (DLQ via `dead`). |
| `src/lib/whatsapp/webhook-processor.ts` | **New.** All webhook handling moved out of the route: `processPersistedEvent` (claim → route by event type → mark) for both the live `after()` callback and the replay endpoint. |
| `src/app/api/whatsapp/webhook/route.ts` | POST now **persists events before acking Meta** (500 ⇒ Meta redelivers; duplicates collapse on `dedupe_key`); signature check additionally accepts per-connection app secrets; GET handshake accepts per-connection verify tokens. Processor split out. |
| `src/app/api/whatsapp/webhook-events/[id]/replay/route.ts` | **New.** Admin-only replay of a DLQ/failed event through the same pipeline; org-scoped via RLS + explicit account filter; audited via `whatsapp_connection_events`; 8 unit tests. |
| Outbound call sites rerouted to the resolver | `flows/meta-send.ts` (+ `connection_id` stamped on message inserts), `automations/meta-send.ts` (stamps `connection_id`), `broadcast-core.ts`, `broadcast-resume.ts`, `send/route.ts`, `send-message.ts`, `react/route.ts`, `templates/submit`, `templates/sync`, `templates/[id]` (PUT/DELETE), `media/[mediaId]`, `health/route.ts`. Clients never send `connection_id`; resolution is server-side only. |
| `resolve-conversation.ts` | Fail-fast "not configured" check now uses `hasAnyConnection` (connections-aware, legacy fallback). |
| `template-webhook.ts` | Stub-row tenant resolution consults connections first, legacy config second (warn + 0-row guard preserved). |
| `api/v1/contacts.ts` | `resolveAuditUserId` prefers a live connection's creator, then legacy config, then account owner; lookup failures degrade (logged), never break the API. |
| Client surfaces | Settings gains **Channels** (`?tab=channels`, read-only operator view) · inbox gains `?connection=<id>` filter + channel picker · `Conversation.connection_id?` typed · `whatsapp_connections_safe` selects in inbox not-configured banner + settings overview. |
| Template header upload | Per-connection Meta App id (`resolved.metaAppId`) with `META_APP_ID` env fallback. |

## Verification evidence (2026-11-29)

- `tsc --noEmit` — **PASS** · `eslint` — **0 errors** (46 warnings, pre-existing class; 6 unused-import warnings introduced this phase were cleaned) · `vitest run` — **162 files / 1,745 tests PASS** (incl. 8 new replay-route tests and all rerouted call sites).
- **Live DB acceptance** (`supabase/ci/verify-phase02.mjs`, embedded PostgreSQL 17): all pre-062 migrations apply; **21/21 checks PASS** — additive mirror, id-preserving conversation/message backfill, ciphertext column exclusion in the safe view, base-table admin-only read, cross-tenant denial on events/health, dedupe-key uniqueness.
- The reroute preserved the **legacy `whatsapp_config` read-path** as a deterministic fallback everywhere (this is deliberate — see [09](./phase-02/09-deployment-rollback.md)).

## Deploy order

1. Apply `062_whatsapp_connections.sql` (additive; app keeps working either order due to the legacy fallback).
2. Deploy the app. Webhook deliveries now persist before ack; the inbox gains the channel filter *if more than one channel exists*.
3. Monitor: `whatsapp_webhook_events.processing_status = 'failed'` / `'dead'` rows (see [10 runbook](./phase-02/10-operations-runbook.md)); legacy-config fallback warn logs.

## Scope honesty — what is NOT done yet

Phase 02 ships the **infrastructure**. The following are deliberately out
of this phase or pending (see [11 limitations](./phase-02/11-limitations-and-next-steps.md)):

- **Connection provisioning UI/API** — creating a *new* connection (e.g. a
  second number) still goes through the legacy WhatsApp tab, which writes
  `whatsapp_config` only. New rows appear as connections only after a
  re-run of the 062 backfill. Connection create/rotate/delete endpoints
  are the follow-up.
- **Lifecycle + health tooling is a library, not a job** —
  `transitionConnectionStatus`, `classifyConnectionHealth`,
  `classifyMetaError`, `encryptConnectionSecret` are exported and
  unit-covered but are not wired into a background probe or the Meta
  error paths yet. `whatsapp_connection_health` is written by nothing
  today; the Channels page renders "No health check recorded yet".
- Per-conversation **routing rules** (send-via-this-connection policies,
  default channel per pipeline) — not in scope.
- `whatsapp_config` **retirement** — requires production reconciliation
  and explicit approval; it stays read-compatible indefinitely for now.
- Webhook processor still runs inside the route (`after()` +
  `maxDuration = 60`), not a durable queue — see Phase 08 note in
  `06-prd-gap-analysis.md`. The DLQ + replay endpoint is the mitigation.

## Behavior-change notes (call out in release notes)

- Inbound webhook deliveries that cannot be persisted now get a **500**
  (Meta redelivers) instead of being acked and lost.
- Duplicate Meta deliveries collapse to one processing run (dedupe keys).
- Status updates / stub creation resolve tenancy from **connections
  first**, legacy config second (previously config-only).
- Outbound sends resolve credentials per **conversation** when a
  `connection_id` is set (they are, after 062 backfill), else per org's
  single live connection, else legacy config.
