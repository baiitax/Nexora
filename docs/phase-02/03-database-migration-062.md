# Phase 02 — Migration `062_whatsapp_connections.sql`

Additive-only. Nothing is dropped; `whatsapp_config` remains fully intact.
Rollback = drop the four new objects + two columns (see
[09](./09-deployment-rollback.md)).

## Objects

### 1. `whatsapp_connections`

One row per `(waba_id, phone_number_id)` per org.

| Column | Notes |
|---|---|
| `id` | uuid PK |
| `account_id` | → `accounts(id)` `ON DELETE CASCADE`; tenancy key |
| `label` | operator-facing name (`'WhatsApp'` on backfill) |
| `meta_app_id`, `app_secret_encrypted` | optional per-connection Meta App; NULL = deployment default |
| `waba_id`, `phone_number_id` | Meta routing keys; globally unique number |
| `display_phone_number`, `verified_name` | display metadata |
| `access_token_encrypted`, `verify_token_encrypted` | AES-256-GCM, app-layer, never client-readable |
| `status` | `draft/connecting/pending/active/degraded/reauthorization_required/disconnected/failed` (CHECK) |
| `registered_at`, `subscribed_apps_at`, `token_expires_at`, `token_version`, `consecutive_failures` | lifecycle + token bookkeeping |
| `mirror_inbound_media` | carried from legacy config on backfill |
| `user_id` | creator/rotator (audit FK, `ON DELETE SET NULL`) |
| `last_error`, `created_at`, `updated_at` | ops |

Indexes: `phone_number_id` unique (mirrors Meta's global number routing),
`(waba_id, phone_number_id)` unique, `account_id`. `updated_at` trigger via
the shared `update_updated_at_column()`.

**RLS:** `SELECT` for org **admins** (`is_account_member(account_id, 'admin')`).
No INSERT/UPDATE/DELETE policies — mutations only via service-role API
routes (deliberate; see [06](./06-security-model.md)).

### `whatsapp_connections_safe` (view)

Member-readable projection. **Excludes** `access_token_encrypted`,
`verify_token_encrypted`, `app_secret_encrypted`, and audit-only internals
not needed by screens. Used by: settings Channels panel, inbox
not-configured banner, settings overview chip, inbox picker. Verified live
by the harness: safe view exposes exactly the non-secret column list.

### 2. `whatsapp_connection_events`

Append-only audit: `event_type` (e.g. `migrated_from_config`,
`webhook_event_replay`, `status_change`), `from_status/to_status`,
`actor_user_id`, `metadata jsonb` (secret-redacted via `redactSecrets` in
the app layer). RLS: org-admin select. Written via service role only.

### 3. `whatsapp_webhook_events`

Durable intake store. Key columns: `dedupe_key` **unique** (idempotency),
`event_type ∈ (message|status|template|unknown)`, `payload jsonb`,
`signature_valid bool` (always true post-verification; kept so replays can
distinguish "verified then failed" from "unsigned"), `processing_status ∈
(pending|processing|processed|failed|dead)`, `attempts`, `max_attempts`
(default 5), `last_error`, `received_at`, `processed_at`, plus `account_id`
/ `connection_id` resolved at persist time (both nullable, `ON DELETE
SET NULL` — an event whose tenancy never resolved is stored but not
API-replayable). RLS: org admins only.

Retryable index: `(received_at) WHERE processing_status IN ('pending','failed')`.

Dedup key formats:
`msg:<wamid>` · `status:<wamid>:<status>:<meta_timestamp>` ·
`tpl:<field>:<sha256(...)>` · `evt:<sha256(raw)>`.

### 4. `whatsapp_connection_health`

One row per connection (PK `connection_id`): `state`, `checked_at`,
`latency_ms`, `display_phone_number`, `quality_rating`, `messaging_limit`,
`waba_subscribed`, `locally_registered`, `last_error`. RLS: any org member
may read. **Nothing writes it in this phase** (follow-up: probe job).

### 5. Columns

`conversations.connection_id uuid → whatsapp_connections(id) ON DELETE
SET NULL`, indexed partial; `messages.connection_id` likewise.

### 6. Backfill (idempotent)

```
INSERT INTO whatsapp_connections (account_id, label, waba_id, phone_number_id,
  access_token_encrypted, verify_token_encrypted, status, registered_at,
  subscribed_apps_at, mirror_inbound_media, user_id, created_at, updated_at)
SELECT … CASE WHEN cfg.status='connected' THEN 'active' ELSE 'disconnected' END …
FROM whatsapp_config cfg WHERE cfg.phone_number_id IS NOT NULL
ON CONFLICT (phone_number_id) DO NOTHING;
```

Then `UPDATE conversations … SET connection_id = conn.id` via
`config.phone_number_id` join (ids preserved), and `UPDATE messages` via
the conversation. A `migrated_from_config` lifecycle event is recorded per
mirrored connection (guarded by NOT EXISTS).

`whatsapp_config` is explicitly kept: comment marks it DEPRECATED;
retirement is a separate, approved migration after production
reconciliation.

## Harness (`supabase/ci/verify-phase02.mjs`)

Embedded PostgreSQL 17; applies 1–061, seeds a legacy config + conversation
+ message, applies 062, asserts (21/21 PASS on 2026-11-29):

- migration applies cleanly; mirrored connection preserves ciphertexts;
  `connected → active`, other → `disconnected`;
- conversation/message backfill **preserves ids** and links them;
- safe view exposes no encrypted columns; base table hidden from members;
- cross-tenant denial: webhook events, connection health, connection
  events, base table; admin/member positive reads;
- dedupe index rejects an exact-duplicate insert while distinct events pass;
- `whatsapp_config` row preserved.

Run: `node supabase/ci/verify-phase02.mjs` (requires `embedded-postgres` +
`pg`, already in devDependencies).
