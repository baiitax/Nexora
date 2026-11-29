# Phase 02 — Deployment & rollback

> Deployment is **not** part of this phase's completion. This document is
> the runbook for when the reviewer approves it.

## Pre-flight

- Review migration 062 diff one final time on staging.
- Snapshot/backup the staging DB (or point-in-time recovery window verified).
- Confirm `ENCRYPTION_KEY`, `NEXT_PUBLIC_SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY` are present in the target environment —
  without the service-role key, `secretsReader` falls back to the caller's
  RLS client and connection reads return nothing (fail-closed, but
  sends would report "not configured").
- `META_APP_ID` optional — only template header uploads with an image
  header use it (falls back to `resolved.metaAppId`).

## Deploy order

1. **Apply 062** (additive; safe to apply before or after the app deploy —
   both orders work because every read path falls back to
   `whatsapp_config`).
   ```
   psql "$STAGING_DB_URL" -f supabase/migrations/062_whatsapp_connections.sql
   ```
2. **Deploy the app.**
   - Webhook intake begins persisting before ack.
   - Settings → Channels appears; inbox `?connection=` works when >1 channel.
3. **Verify** (see [08](./08-verification-guide.md) §manual checklist).
4. Watch for 15 minutes: `whatsapp_webhook_events` failed/dead rows,
   `connectionLog('warn')` legacy-fallback lines (they tell you rows the
   backfill didn't cover — investigate rather than ignore), Meta delivery
   dashboard error rate.

## Production rollout (only after explicit approval)

Same order, per environment, with a soak between staging and prod.
062 is idempotent (`ON CONFLICT DO NOTHING`, `IF NOT EXISTS`,
`DROP POLICY IF EXISTS` guards) — re-running is safe.

## Rollback

Two levels:

**A. App-only rollback** — redeploy the previous app version. The new
tables/columns are inert to it; intake returns to `after()`-only. Data
persisted meanwhile is harmless. (Recommended first response to a bad
deploy.)

**B. Full schema rollback** (data loss for Phase 02 tables only;
`whatsapp_config` is untouched and remains authoritative):

```sql
DROP VIEW IF EXISTS public.whatsapp_connections_safe;
ALTER TABLE public.conversations DROP COLUMN IF EXISTS connection_id;
ALTER TABLE public.messages      DROP COLUMN IF EXISTS connection_id;
DROP TABLE IF EXISTS public.whatsapp_connection_health;
DROP TABLE IF EXISTS public.whatsapp_webhook_events;
DROP TABLE IF EXISTS public.whatsapp_connection_events;
DROP TABLE IF EXISTS public.whatsapp_connections;
```

`whatsapp_config`, `conversations`, `messages` keep all pre-062 data.

## Legacy retirement (NOT this phase)

Retirement of `whatsapp_config` = separate migration, requires: zero
`legacy_config` fallback logs in prod for a soak period, reconciliation
report (row counts vs connections mirror), explicit approval. Until then
the fallback stays — it is the rollback seam and costs one indexed read.

## Environment boundaries (unchanged)

No new env vars are **required**. Optional: per-connection app secrets are
stored in-table (encrypted), not in env. `META_APP_ID` stays deployment-wide.
`SUPABASE_SERVICE_ROLE_KEY` remains mandatory in any environment where
credential reads happen (as it already was for webhooks/config).
