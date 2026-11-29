# Phase 02 — Limitations & next steps

What this phase does **not** do, honestly, and what should come next.

## Limitations (shipped today)

1. **No provisioning path for additional connections.** Creating number
   #2 happens via Meta onboarding manually; the legacy WhatsApp tab
   writes `whatsapp_config` only, and it is **not** mirrored into
   `whatsapp_connections` in real time (062 backfill ran once). Until the
   provisioning API lands, additional connections must be created as rows
   under `whatsapp_connections` via service role (token encrypted, status
   `active`) — the outbound/inbound resolution picks them up immediately.
2. **Health is unwritten.** `whatsapp_connection_health` +
   `classifyConnectionHealth` + `classifyMetaError` +
   `transitionConnectionStatus` + `encryptConnectionSecret` exist as a
   tested library, wired to nothing. The Channels panel therefore shows
   "No health check recorded yet" and connections never auto-degrade.
3. **No token rotation API, no expiry watchdog.** `token_expires_at` is
   stored; nothing reads it yet.
4. **Webhook processing is not a queue.** `after()` + `maxDuration = 60`;
   the DLQ + replay endpoint is the mitigation, not a substitute for
   Phase 08's durable worker.
5. **Single callback URL per Meta App** — multi-App WABAs required
   `META_APP_SECRET` comma lists before this phase and still do for
   apps without per-connection secrets (connections *may* carry their
   own `app_secret_encrypted`; the handshake/signature accept both).
6. **Routing rules absent.** No per-pipeline/per-queue default channel,
   no agent-visible channel toggle on send. Inbox filters; it doesn't
   steer.
7. **`whatsapp_config` retirement** — pending reconciliation + approval.
8. **Ordering** — no global serialization across events of the same
   connection.
9. **Verification boundary** — local green + harness; staging
   rollout/browser e2e/PRD sign-off pending (deployment explicitly not
   authorized by this phase).

## Next steps (in dependency order)

1. **Provisioning API + wizard**: `POST /api/whatsapp/connections` —
   validate WABA/number/token against Meta, encrypt, insert, subscribe,
   register (PIN), write `registered_at`/`subscribed_apps_at`, record
   `migrated_from_config`-style event. Rotate/disconnect/delete siblings.
   Settings → Channels gains create/rotate/delete actions.
2. **Health probe job**: scheduled (pg_cron or Vercel cron) —
   `getPhoneNumberHealth` per active connection → upsert
   `whatsapp_connection_health`; on OAuth/expiry (classifyMetaError)
   transition `active → degraded → reauthorization_required` with
   `transitionConnectionStatus` + `whatsapp_connection_events` record.
3. **Token expiry watchdog** off `token_expires_at`.
4. **Template header upload for per-connection apps** — already unblocked
   (`metaAppId` plumbed); confirm against a second-app WABA.
5. **Retirement migration**: drop `whatsapp_config` after zero
   `legacy_config` fallback logs observed + reconciliation report.
6. **Phase 08**: durable webhook queue; replaces `after()`; replay
   endpoint stays valid for the DLQ.

## Risk register (delta vs phase-00 R-register)

| Risk | Severity now | Note |
|---|---|---|
| Provisioning gap → users expect 2nd number wizard | medium | Documented; legacy fallback keeps single-number installs fully working |
| `after()` loss window | low (mitigated) | persist-before-ack + DLQ + replay; queue deferred to Phase 08 |
| Cipher mismatch on manual rotations | medium | Runbook §rotation keeps one source of truth during transition |
| Fallback log noise mistaken for errors | low | warn + scope tag; alert only on >0 for sustained window |
| Safe-view scope creep (a future column leaks a secret) | low | Harness asserts exact column list on every run |
