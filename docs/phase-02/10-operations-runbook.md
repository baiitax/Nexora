# Phase 02 — Operations runbook

## Triage: inbound messages stopped / empty threads

1. `select processing_status, count(*) from whatsapp_webhook_events
   group by 1` — growth in `failed` or `dead` = handler problem.
2. `select id, event_type, attempts, last_error, received_at from
   whatsapp_webhook_events where processing_status in ('failed','dead')
   order by received_at desc limit 20;`
3. Common causes & fixes:
   - `no connection or legacy config for phone_number_id …` — number
     disconnected from Meta or row missing; reconnect, then replay.
   - Cipher/decrypt errors — `ENCRYPTION_KEY` rotated or row corrupted;
     restore key; investigate row; decrypt never auto-falls-back.
   - Handler DB failures — see `connectionLog` lines (`scope:'whatsapp'`).
4. Replay one: `POST /api/whatsapp/webhook-events/<id>/replay` as an org
   admin. `200`/`processed` ⇒ done. `409` ⇒ a worker holds the claim —
   check for a stuck `after()`; `failed`/`dead` ⇒ fix root cause, replay
   again. Replays are rate-limited (30/min/admin).
5. Bulk: no bulk replay endpoint by design — replay in batches via admin
   script against the service role, or fix and wait for Meta's retry
   (expired by now; replay is the path).

## Triage: sends failing org-wide

1. Logs: `falling back to legacy config` warn ⇒ 062 never applied (or
   mirror missed rows). Apply 062; verify mirror (row counts vs
   `whatsapp_config` where `phone_number_id is not null`).
2. `connection … not found` ⇒ row exists but id mismatch; check
   `conversations.connection_id` points at a live row.
3. Decrypt failures ⇒ `ENCRYPTION_KEY` mismatch; never swap keys blindly.

## Triage: one bad number among several

- Settings → Channels → select the number: status `degraded`/`failed`
  or `consecutive_failures` > 0; health card (when populated) carries
  `last_error`, `quality_rating`, `messaging_limit`.
- Outbound for that number keeps resolving (resolver uses it while
  status ∈ active|degraded|pending); a `reauthorization_required` /
  `disconnected` number should be rotated/reconnected — until the admin
  provisioning API lands, that still happens via the Meta-side token
  regeneration + legacy WhatsApp tab, which updates `whatsapp_config`;
  then re-run the 062 backfill block to refresh the connection row
  (safe, idempotent).

## Token rotation (manual, until API)

1. Generate new system-user token in Meta.
2. Update the connection row:
   `update whatsapp_connections set access_token_encrypted = <gcm>, token_version = token_version + 1, consecutive_failures = 0, last_error = null, updated_at = now() where id = '<conn>'`
   (or re-run the 062 upsert from the legacy row — simpler, keeps one
   source of truth during the transition).
3. Verify with a test send; then `POST …/verify-registration` for the
   Meta-side checks.

## Rotation of the deployment app secret

Add the new secret to `META_APP_SECRET` (comma-separated), redeploy,
rotate in Meta, then remove the old one. Per-connection app secrets are
rotated by writing `app_secret_encrypted` via service role.

## Metrics worth alerting on

- `whatsapp_webhook_events` rows entering `failed|dead` (rate > 0 for
  >10 min)
- send error rate by `connections.id` (log field `connection_id`)
- safe-view fallback hits (count of `falling back to legacy config`)

## Evidence to capture for the Phase 02 reviewer

- harness output (`21/21`), vitest summary (`162 files / 1,745 tests`),
  CI run URL, staging apply log, and one successful replay round-trip.
