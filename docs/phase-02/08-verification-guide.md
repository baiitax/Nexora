# Phase 02 — Verification guide

## Fast gates (this repo, this machine)

```bash
npm ci
./node_modules/.bin/tsc --noEmit        # typecheck — clean
npm run lint                            # eslint — 0 errors (warnings pre-existing)
./node_modules/.bin/vitest run          # 162 files / 1,745 tests PASS (2026-11-29)
node supabase/ci/verify-phase02.mjs     # embedded Postgres 17 — 21/21 PASS
```

CI (`.github/workflows/ci.yml`) is the authoritative build gate
(`next build` is not run locally here — sandbox OOM; Phase 00 documented
this as R-12). Do not mark release sign-off on a local build claim; wait
for CI or run it on a ≥4 GB machine.

## What the migration harness proves

`verify-phase02.mjs` applies migrations 001–061 to scratch embedded
PostgreSQL, seeds a legacy config + conversation + message, applies 062,
and asserts (all PASS):

- mirrored connection keeps ciphertexts; `connected → active`, else
  `disconnected`; `token_version` starts at 1;
- `conversations.connection_id` / `messages.connection_id` backfilled,
  ids preserved;
- safe view column list = non-secret only;
- base table admin-only; cross-tenant denial for webhook events,
  health, events log; member/admin positive reads;
- `dedupe_key` unique collision rejects a duplicate delivery;
- `whatsapp_config` row untouched.

## Targeted unit suites worth knowing

| Suite | Why |
|---|---|
| `webhook-events/[id]/replay/route.test.ts` | replay tenancy/claim/audit (8 tests) |
| `send-message.test.ts`, `send/route.test.ts` | resolver reroute preserved behaviour |
| `template-webhook.test.ts` | connections-first stub tenancy |
| `broadcast-core/resume.test.ts` | resolver reroute in broadcast paths |
| `health/route.test.ts` | disconnected-state behaviour |
| `resolve-conversation/test.ts` | `hasAnyConnection` fail-fast |
| `automations/meta-send.test.ts`, `flows/…` | `connection_id` stamping |
| `auto-reply.test.ts` | typing indicator threaded `conversationId` |

## Manual smoke checklist (staging, after 062)

1. Settings → Channels renders existing mirrored connection(s) with
   correct status; Channels empty state on a fresh install.
2. Inbox: one channel ⇒ no picker; `?connection=<id>` from a second
   number ⇒ list narrows; picker round-trips the URL.
3. Send a template + text; confirm `messages.connection_id` set;
   conversation row stamped on first send.
4. Force a webhook handler failure (bad media id) ⇒ row in
   `whatsapp_webhook_events` `failed`; replay via API ⇒ `processed`;
   `webhook_event_replay` row in `whatsapp_connection_events`.
5. Two deliveries same message ⇒ one `processed` row (duplicate collapsed).
6. `GET /api/whatsapp/webhook` handshake with a **per-connection** verify
   token succeeds.
7. Disconnect the number in Meta ⇒ sends still resolve (legacy fallback
   absent → calls fail with `whatsapp_not_configured`, never 500).

## Sign-off boundary

Local green ✅. **Not** signed off until: staging apply + browser e2e +
independent PRD-checklist review. No production deploy is implied by any
doc in this set.
