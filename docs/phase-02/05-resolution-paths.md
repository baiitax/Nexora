# Phase 02 — Credential & tenancy resolution paths

## `resolveOutboundConnection(db, accountId, conversation)`

- Inputs: any `SupabaseClient` (RLS user client from routes, service-role
  from engines/webhook); `conversation` is the `{ connection_id } | null`
  row the caller already loaded (or `null` for "no conversation context":
  broadcasts, template management, profile-scoped checks).
- Precedence: **1)** conversation connection (verified to exist + belong
  to the caller's account — a forged id pointing across orgs resolves to
  nothing), **2)** org live connection (`active|degraded|pending`,
  newest first, 1 row), **3)** legacy `whatsapp_config` by
  `account_id`, decrypting with self-heal for legacy-CBC tokens.
- Returns: `{ source, connectionId, phoneNumberId, wabaId, accessToken
  (decrypted), mirrorInboundMedia, ownerUserId, rawEncryptedToken,
  legacyConfigId, metaAppId, registeredAt, subscribedAppsAt, lastError }`.
- Never throws for "not found"; **decrypt throws propagate**;
  list-query failures degrade to legacy fallback with a warn log.

`resolveInboundConnection(db, phoneNumberId)` — same precedence by Meta's
`phone_number_id`; returns the above + `accountId`. `hasAnyConnection` —
cheap boolean (fail-fast guards). Both are in `connections.ts`.

## Service-role boundary (`secretsReader`)

Connection tables (and `whatsapp_config` ciphertexts) are **never** read
through the caller's RLS client in production: the base connection table
is admin-only, and ciphertext columns are outside member scope. All
credential reads/writes go through a module-cached service-role client
(`NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`,
`persistSession: false`). In unit tests the env is absent → the passed
client is used, which is why every suite passes against fakes.

## Call sites rerouted in this phase

| Call site | Before | After |
|---|---|---|
| `flows/meta-send.ts` | `loadAccountMetaCredentials` read config | resolver via `conversationId?`; `connection_id` stamped on all 3 message inserts |
| `automations/meta-send.ts` | config lookup | resolver; `connection_id` stamped |
| `broadcast-core.ts` | config | resolver (null conversation → org live connection) |
| `broadcast-resume.ts` | config | resolver re-resolved per resume run |
| `send-message.ts` | config + lazy backfill | resolver; stamps conversation `connection_id` lazily (still) |
| `send/route.ts`, `react/route.ts` | config | resolver |
| `templates/submit`, `templates/sync`, `templates/[id]` (PUT/DELETE) | config | resolver; header upload gets `resolved.metaAppId` |
| `media/[mediaId]/route.ts` | config (profile→account→config) | resolver |
| `health/route.ts` | config | resolver; `state: 'disconnected'` when unresolved |
| `ai/auto-reply.ts` (typing indicator) | 2-arg credential load | threaded `conversationId` (3-arg) |
| `resolve-conversation.ts` | config existence probe | `hasAnyConnection` |
| `template-webhook.ts` (stub tenant) | config by `waba_id` | connections first, config second |
| `api/v1/contacts.ts` (audit user) | config `user_id` | live connection creator → config → account owner |
| `config/verify-registration/route.ts` | config row read directly | resolver (+`registeredAt`/`subscribedAppsAt`/`lastError` surfaced); same response shape |
| webhook GET handshake | config verify tokens | connections **and** config tokens accepted; per-connection GCM tokens participate |
| webhook POST signature | deployment secret only | deployment + per-connection app secrets |
| Client `inbox/page.tsx`, `settings-overview.tsx` | `.from('whatsapp_config')` | `whatsapp_connections_safe` with config fallback |
| `settings/whatsapp-config.tsx`, `config/route.ts` | — | **unchanged by design** — the legacy Settings surface still writes `whatsapp_config` (see limitations) |

## Settings → Channels data path

`whatsapp_connections_safe` (members) + `whatsapp_connection_health`
(members) — read-only. No secrets, no mutations in this phase.

## Token handling invariants

- Plaintext tokens exist only inside request/handler memory; nothing is
  serialized to clients, logs, or `whatsapp_connection_events`
  (`redactSecrets` applied to event metadata; `secret:`/`token`/`key`-ish
  keys are stripped).
- Legacy CBC ciphertexts self-heal to GCM on read (fire-and-forget,
  idempotent). Connection rows are always written GCM.
- `rawEncryptedToken` is carried on the resolved shape solely for the
  self-heal; never expose it.
