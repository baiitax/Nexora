# Phase 02 — Security model

## Assets & trust boundaries

| Asset | Where | Protection |
|---|---|---|
| Access token / verify token / app secret (per connection) | `whatsapp_connections` ciphertext columns | AES-256-GCM (`ENCRYPTION_KEY`), service-role reads only, never in view, never in logs |
| Legacy config ciphertexts | `whatsapp_config` | unchanged (017 RLS + service-role reads post-phase-02) |
| Webhook payloads (message content!) | `whatsapp_webhook_events.payload` | org-admin-only SELECT; no member access; not in safe view |
| Lifecycle audit | `whatsapp_connection_events` | org-admin-only SELECT; metadata secret-redacted |
| Connection identity (label/number/status) | `whatsapp_connections_safe` | member-readable (by design — needed for inbox filter) |
| Registration/health | `whatsapp_connection_health` | member-readable (no secrets; ops metadata) |

## RLS matrix (post-062)

| Table/view | member | admin | service role |
|---|---|---|---|
| `whatsapp_connections` | ✗ | SELECT | all (bypasses RLS) |
| `whatsapp_connections_safe` | ✓ SELECT | ✓ | ✓ |
| `whatsapp_connection_events` | ✗ | SELECT | all |
| `whatsapp_webhook_events` | ✗ | SELECT | all |
| `whatsapp_connection_health` | ✓ SELECT | ✓ | ✓ |
| `whatsapp_config` | policies unchanged (017) | unchanged | all |
| `conversations` / `messages` | unchanged (account-scoped) | ✓ | all |

Deliberate: **no INSERT/UPDATE/DELETE policies for `authenticated`** on the
new base tables — all mutations flow through service-role API routes that
enforce roles explicitly (`requireRole`). This removes a whole class of
"member edited their org's connection row" attacks and keeps audit
on the server.

## Webhook signature path

Raw-body HMAC over the exact bytes Meta signed; candidates = deployment
`META_APP_SECRET` (may be a comma list) + each active connection's
`app_secret_encrypted` (decrypted server-side, 60 s cache). Constant-time
comparison; failure ⇒ 401 (never 200). Per-connection secrets widen which
apps may sign — they never widen *what* is signed or skip persistence.

## Tenancy invariants (tested)

- A forged `phone_number_id` in an inbound delivery resolves to the
  owning org only.
- A forged `connection_id` supplied by a browser is never honoured —
  handlers take `conversationId` and resolve server-side.
- Cross-org reads of events/health/events-log are denied by RLS
  (harness) and by explicit `account_id` predicates in API routes.
- Replay endpoint: 404 for foreign events (no existence oracle);
  409 while claimed; audit written on every attempt.

## Secrets in logs

`connectionLog` emits structured JSON with org/connection/event ids; secret
material never logged. `hashSecretForLog` exists for cases that need a
stable fingerprint. Event metadata passes `redactSecrets` (drops
`access_token`/`token`/`secret`/`app_secret`-shaped keys, recursively).

## Known limitations / follow-ups

- `META_APP_SECRET` / `META_APP_ID` remain **deployment-wide**; a
  connection may override the app secret (signature) and app id (template
  header upload), but there is still one webhook callback URL per Meta
  App — Meta-side subscription is per WABA.
- Token rotation API + scheduled `token_expires_at` watchdog: follow-up.
- `whatsapp_connection_events` write paths exist for replay and (future)
  lifecycle transitions; Meta-error-driven transitions are library-only
  today.
