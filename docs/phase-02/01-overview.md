# Phase 02 — Overview

## Why this phase exists

The NEXORA PRD requires **one organisation → many WhatsApp connections**
(PRD §8.1) — several WABAs / Meta Apps / phone numbers under one tenant —
whereas the wacrm foundation is **one `whatsapp_config` row per org**
(016/013/017). `META_APP_SECRET` / `META_APP_ID` are deployment-wide, so a
multi-WABA install also needs per-connection credentials to be a
first-class, encrypted, server-only concern.

Phase 02 is deliberately the **infrastructure** phase: schema, durable
intake, credential resolution, tenancy plumbing, audit, and an operator
view. Product-level provisioning (a "Connect number" wizard for the 2nd+
connection) is a follow-up (see [11 limitations](./11-limitations-and-next-steps.md)).

## Scope (as shipped)

| Area | Delivered |
|---|---|
| Schema | `whatsapp_connections`, `whatsapp_connection_events`, `whatsapp_webhook_events`, `whatsapp_connection_health`, `whatsapp_connections_safe` (migration 062, applied additively with backfill) |
| Tenancy | RLS everywhere; member-safe view exposes no ciphertext; base tables admin-select; events/health cross-tenant denial verified |
| Webhooks | Persist-before-ack intake; dedupe; claim/mark; DLQ (`dead`); replay endpoint (admin, org-scoped, audited) |
| Outbound | `resolveOutboundConnection` — conversation → live org connection → legacy config; every production send/template/broadcast/media/health/react call site rerouted; server-side only (never a browser-supplied `connection_id`) |
| Inbound | `resolveInboundConnection` by `phone_number_id`; per-connection app secrets for signature verification; per-connection verify tokens in the handshake |
| UI | Settings → **Channels** (read-only operator overview); inbox `?connection=` filter + picker (hidden unless >1 channel or deep-linked); `Conversation.connection_id` |
| Verification | 1,745 tests; embedded-Postgres harness 21/21 |

## Non-goals (explicitly)

- Product provisioning of new connections (UI/API for create/rotate/delete)
- Background health probe / token-refresh jobs
- Per-conversation or per-pipeline channel routing rules
- Dropping `whatsapp_config` (requires reconciliation + explicit approval)
- Durable queue (webhooks still processed in-route, now with a DLQ + replay)

## Tenancy model recap

Both Phase 01 and Phase 02 hang off the same tenancy key: `account_id`.
A connection belongs to exactly one account (`ON DELETE CASCADE`); a
conversation's `connection_id` scopes which channel its traffic uses;
messages inherit via conversation for reporting (`messages.connection_id`
is stamped at insert). Cross-tenant access fails closed everywhere —
verified live by `supabase/ci/verify-phase02.mjs`.

## Glossary

- **Connection** — one `(WABA, phone_number_id)` pair an org owns; the new
  unit of WhatsApp tenancy.
- **Channel** — the operator-facing word in the UI for a connection.
- **Live connection** — status ∈ `active | degraded | pending` (the
  resolver's "usable" set).
- **Legacy fallback** — reads routed to `whatsapp_config` when no
  connection exists (pre-062 deployments); always after the connections
  lookup, always logged.
- **DLQ** — `processing_status = 'dead'` webhook events; replayed via
  `POST /api/whatsapp/webhook-events/[id]/replay`.
- **Safe view** — `whatsapp_connections_safe`: non-secret projection for
  org members.
