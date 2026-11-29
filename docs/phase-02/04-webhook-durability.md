# Phase 02 — Webhook durability (durable intake, DLQ, replay)

## Failure model before this phase

Meta acked-first (`200` → `after()` work). Losses happened silently when the
function froze before the message insert landed (issue #301 class): the
inbox showed an empty thread, nothing logged.

## Intake algorithm (POST `/api/whatsapp/webhook`)

1. **Capped body read** (`readCappedBody`) → 413 on overflow.
2. **HMAC-SHA256 verify** against deployment `META_APP_SECRET` *and* every
   per-connection `app_secret_encrypted` (loaded via service role, cached
   60 s; on load failure we fall back to deployment secrets and warn) —
   `401` on mismatch. Signature bypass is impossible by construction; the
   per-connection secrets widen which apps may sign, not whether.
3. **Drafts** — `buildWebhookEventDrafts(body)` flattens entry/changes
   into units: `message`, `status`, `template`, `unknown`.
4. **Tenancy resolution per `phone_number_id`** — `resolveInboundConnection`
   (service role), cached per request; used to stamp
   `account_id`/`connection_id` on the event rows.
5. **Persist first** — `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`.
   Rows actually inserted are processed; duplicates are reported, never
   re-processed.
6. **Any persist failure ⇒ 500, no ack.** Meta redelivers; the retry
   dedupes via the unique index. This is the at-least-once seam.
7. `after()` processes persisted events through `processPersistedEvent`
   (same code path as replay).

## Event lifecycle

```
pending ──claim──▶ processing ──ok──▶ processed
   ▲                   │
   │                   ▼ fail (attempts++)
   │              attempts >= max_attempts ? dead : failed
   └───────────────────┘   (replayed via API)
```

`claimEvent` flips `pending|failed|dead → processing` atomically
(`UPDATE … WHERE status IN (…)` returning id) — concurrent replay + live
worker cannot double-run the same row. `markEventFailed` increments
`attempts`, stores the (truncated, 1000-char) error, and parks the row in
`dead` once exhausted. `markEventProcessed` clears `last_error`.

`unknown` events are persisted for observability and marked processed
without side effects.

## Replay endpoint

`POST /api/whatsapp/webhook-events/[id]/replay` (admin only)

- Auth: `requireRole('admin')`; 401/403 outside that.
- Rate limit: `whatsappAdmin` bucket (30/min/user).
- Tenancy: event read through the caller's RLS-scoped client **and**
  filtered on `account_id = ctx.accountId` — foreign/unknown-org events
  are indistinguishable from absent (404), no existence oracle. Events
  with `account_id IS NULL` are **not replayable via API** (they need
  manual recon against the owning number).
- States: `processed` → 200 `already_processed` (no re-execution);
  `processing` → 409 (claim held elsewhere); `failed|dead|pending` →
  re-driven through `processPersistedEvent`.
- Outcome read-back under the same RLS scope; audit row written to
  `whatsapp_connection_events` (`webhook_event_replay`, with
  from/to status + attempts). 200 on success, 502 on repeated failure.
- Covered by 8 unit tests (`route.test.ts`).

## Operational notes

- Watch `whatsapp_webhook_events` where `processing_status IN
  ('failed','dead')`. See [10 runbook](./10-operations-runbook.md).
- Payloads may carry message content → SELECT is org-admin only, and the
  table is never exposed to members.
- `signature_valid` separates "verified then failed" from theoretical
  unsigned rows (today: always true — we reject before persist).

## Known boundaries

- Processing still runs in-route (`after()`, `maxDuration = 60`) — durable
  queueing is Phase 08 work; the DLQ + replay is this phase's mitigation.
- Media mirroring for inbound media happens inside message processing;
  its failure fails the event (DLQ), same as any other handler error.
- Cross-connection ordering is per-event, not globally serialized —
  events for different numbers process independently.
