# Phase 02 — Architecture

## Component map

```
                        ┌────────────────────────────────────────────┐
 Meta ──webhook──▶  /api/whatsapp/webhook (route.ts)                  │
                        │ 1. HMAC verify (deployment + per-connection │
                        │    app secrets)                             │
                        │ 2. buildWebhookEventDrafts(body)            │
                        │ 3. resolve tenancy+connection per phone_id  │
                        │ 4. PERSIST rows (whatsapp_webhook_events)   │
                        │    ── failure ⇒ 500 (Meta redelivers) ──    │
                        │ 5. ack 200                                  │
                        └───────────────┬────────────────────────────┘
                                        │ after() / replay endpoint
                                        ▼
                       webhook-processor.ts  processPersistedEvent
                        claim → handle → mark processed | failed
                        (failed ≥ max_attempts ⇒ dead = DLQ)

 Outbound: any call site ─▶ resolveOutboundConnection(db, accountId, conversation?)
                                   │ 1) conversation.connection_id (server-side truth)
                                   │ 2) org live connection (status IN active|degraded|pending)
                                   │ 3) legacy whatsapp_config (fallback, logged)
                                   ▼
                         { phoneNumberId, accessToken (decrypted), wabaId, metaAppId, ... }

 Inbox UI: ?connection=<id> filters CONVERSATION_SELECT rows;
           picker lists whatsapp_connections_safe (member-safe).
 Settings UI: Channels section lists connections + latest health (read-only).
```

## The two credential stores (intentional overlap)

| | `whatsapp_config` (legacy) | `whatsapp_connections` (Phase 02) |
|---|---|---|
| Cardinality | one row / org | N rows / org |
| RLS | member-usable per 017 policies | base table admin-select only; members read `whatsapp_connections_safe` |
| Ciphertext columns | `access_token`, `verify_token` | `access_token_encrypted`, `verify_token_encrypted`, `app_secret_encrypted` |
| Written by | legacy Settings → WhatsApp tab | 062 backfill; future admin API |
| Read by (post-Phase-02) | **fallback only** | primary |

Both stores hold AES-256-GCM ciphertexts under the same `ENCRYPTION_KEY`,
so the 062 backfill copies ciphertext **verbatim** — no re-encryption,
no plaintext ever at rest outside the app layer.

## Resolution precedence (outbound)

1. **Conversation's own `connection_id`** — authoritative when set. Set on
   first send through the new model (send-message stamps it lazily) and
   backfilled by 062 for every pre-existing conversation/message.
2. **Org's live connection** — first-by-`created_at desc` row with status
   ∈ (`active`, `degraded`, `pending`). This keeps single-connection
   installs behaving exactly as before.
3. **Legacy `whatsapp_config`** — pre-migration safety net; every use is
   logged with `connectionLog('warn', …, 'falling back to legacy config')`.

Failure semantics:
- "not found" → `null` (caller raises its usual `whatsapp_not_configured`).
- connection-list query/throw → **legacy fallback with warn log** (never a
  500 for the send path).
- **decrypt throws → propagates.** Never swap credential sets silently.
- template header handle upload uses the connection's `meta_app_id`
  (falling back to deployment `META_APP_ID`).

Inbound resolution (`resolveInboundConnection`) mirrors this by
`phone_number_id` (the Meta routing key), with identical fallback and the
same decrypt-propagates rule.

## Durable intake (why persist-before-ack)

Before this phase, intake ran in `after()` and acked Meta first — a
crashed function lost the customer's message while the inbox showed an
empty thread (issue #301 class). Now:

1. Signature required (HMAC over raw bytes; per-connection secrets
   participate via `getConnectionAppSecrets`, cache 60 s).
2. One row per **unit of work** persisted first (`message`, `status`,
   `template`, `unknown`). Idempotency = unique `dedupe_key`; duplicates
   return `duplicates: n` and no second processing.
3. Unpersistable ⇒ **no ack** (500) ⇒ Meta retries.
4. Processing is claimed atomically (`pending|failed|dead → processing`),
   so a replay and the live worker can't double-execute.
5. `max_attempts` (default 5) exhaustion routes to `dead` — the DLQ — and
   the replay endpoint (`/api/whatsapp/webhook-events/[id]/replay`,
   admin-only, org-scoped, audited) re-drives it.

## Deliberate non-features

- No browser-supplied `connection_id` anywhere. The API shape takes
  `conversationId`; the connection is always derived server-side.
- No writes to base connection tables outside service-role code paths
  (RLS has no INSERT/UPDATE/DELETE policies for `authenticated`).
- Health is read by the UI but not yet *written* (no probe job in this
  phase).
