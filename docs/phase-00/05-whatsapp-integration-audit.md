# 05 — WhatsApp Integration Audit (PRD §8 / §8.9 Focus)

## Current implementation

### Connection model
- Table `whatsapp_config`: **one row per account** (`UNIQUE(account_id)` since migration 017; previously `UNIQUE(user_id)`), plus **global `UNIQUE(phone_number_id)`** (migration 013) preventing the same number being claimed by two orgs.
- Columns (conceptual): connection name, phone_number_id, waba_id, access token (AES-256-GCM), verify token, display phone, registration status (`verify-registration` route; two-step PIN), business profile sync, quality rating (`phone-health.ts`), timestamps.
- Save flow (`/api/whatsapp/config`): verifies the number with Meta using the supplied token → registers phone (`POST /{phone_number_id}/register`) → subscribes WABA to the app (`POST /{waba_id}/subscribed_apps`) → stores encrypted token.

### Webhook ingress (`/api/whatsapp/webhook`)
- GET: `hub.mode=subscribe` + `hub.verify_token` must equal a token stored by **any** account (multi-account handshake simplicity; documented).
- POST: size-capped raw body → HMAC-SHA256 `X-Hub-Signature-256` verified against comma-separated `META_APP_SECRET` (constant-time) → JSON parsed → routed by `phone_number_id` to the owning account → unknown phone IDs rejected → statuses applied via precedence-aware `message-status-sync.ts` (queued→sent→delivered→read; no regression; failures recorded, migration 042 `message_failure_reason`) → inbound messages resolved to contacts (phone normalize; BSUID `from_user_id` fallback since Meta username rollout) → conversations resolved/created/reopened (`resolve-conversation`, `reopen`, `first-inbound` idempotent claim) → `after()`: automation engine dispatch, flows dispatch, AI auto-reply, broadcast reply flagging, outbound webhooks.

### Outbound
- `send-message.ts` + `meta-api.ts`: direct Cloud API calls; idempotency via message rows + status webhooks; broadcast path adds leases (`broadcast-delivery-lease.ts`) + resume (`broadcast-resume`) to survive crashes and respect Meta throughput.

### Templates
Full lifecycle: create/edit/submit to Meta (image-header via **app-scoped Resumable Upload** — requires `META_APP_ID`, single value), sync status from webhooks (`template-webhook.ts`), category edit, validation, preview. Dry-run flag for CI.

### Health & ops
`phone-health.ts` (quality/limit indicators), `/api/whatsapp/health`, troubleshooting doc, delivery failure surfacing (`meta-error-explain.ts`).

## The PRD §8.9 question, answered with evidence

> “The current WACRM foundation has a deployment-level Meta App configuration limitation for certain operations involving multiple Meta Apps. The redesigned integration must evaluate connection-level Meta App configuration…”

**Confirmed, with nuance:**

| Capability | Per-account or deployment-global today | Verdict for NEXORA |
|---|---|---|
| Phone Number ID / WABA ID / token / verify token / PIN | **Per account** (`whatsapp_config` row) | Keep; generalise to N rows (Phase 02) |
| Webhook callback URL | Per Meta App (customer sets it in Meta App dashboard) | Document per-app setup; or platform-managed app (embedded signup, Phase 02+) |
| `META_APP_SECRET` (signature verification) | Deployment, **but comma-separated list supported** | Replace with **per-connection secret**; keep env list as legacy fallback |
| `META_APP_ID` (Resumable Upload for image-header template samples) | Deployment, **single value only** | Must become per-connection `meta_app_id` + `meta_app_secret`; today every WABA’s image-header uploads flow through one app — wrong owner’s app may sign/upload for another tenant’s assets |
| `subscribed_apps` (WABA subscribes to the app the token belongs to) | Done at save time with the **account’s own token** → correct app automatically | Already correct per connection; keep |
| Template media operations | App-scoped by Meta | Route via connection’s app credentials |
| Embedded Signup (PRD §8.4) | **Not implemented** | Phase 02: design + spike; requires Meta App Review for production; stores per-connection tokens directly from Meta |

**Bottom line:** Multi-WABA under **one Meta App** works today. Multi-Meta-App is *partial*: signatures OK (list), but app-scoped template media upload and any future Embedded Signup are not connection-scoped. This is the limitation the PRD flags. The Phase 02 design (see 07 §5) resolves it by making Meta App credentials first-class columns of the connection record.

## Gaps vs PRD §8

1. **Multiple connections per org** — blocked by `UNIQUE(account_id)`; needs `whatsapp_connections` (or nullable unique redefinition + connection_id FKs on messages/conversations/templates/broadcasts to keep attribution). Messages need `connection_id` for routing, health, per-number entitlements (PRD §15) and per-number analytics (PRD §7.9).
2. **Connection health model** — exists (`phone-health`) but no persistent `channel_health_events` history; no alerting hooks (PRD §8.8/§16.5).
3. **Durable webhook pipeline** — `after()` + `maxDuration=60` (see 04 W-6).
4. **Message state history** — current model keeps latest-state + `pending_message_statuses`; PRD §8.7 wants **status history** preserved (append-only) to audit out-of-order callbacks. Add `message_status_events`.
5. **Entitlement hooks** — sending doesn’t check plan limits (none exist yet) (PRD §15.6).
6. **24h window UX** — composer does warn/template-gate? (Not verified in this pass; assume partial — check in Phase 02 implementation, PRD §7.7.)
7. **Rate limiting** — present in parts (AI caps), but no unified per-connection/per-tenant outbound rate limiter (PRD §15.6/§23.3).

## Preserved strengths to carry into Phase 02
Status-precedence machine, broadcast leases/resume, template lifecycle subsystem, BSUID identity resolution, encrypted-at-rest tokens, verify-on-save flow, multi-secret signature verification, media mirror to Supabase Storage (re-scope to `account-<id>/` prefix consistently).

## Phase 02 spike checklist (feeds implementation)
- [ ] Meta Embedded Signup feasibility with NEXORA’s own Meta App (App Review timeline; permissions: `whatsapp_business_management`, `whatsapp_business_messaging`)
- [ ] Per-connection `meta_app_id`/`meta_app_secret_cipher` + webhook signature check order (identify connection by `phone_number_id` **before** signature — safe: select only `id` by phone_number_id, compare that connection’s secret, keep env-list fallback)
- [ ] `whatsapp_connections` DDL + backfill from `whatsapp_config` (1:1) + FK propagation for messages/conversations/templates/broadcast_recipients
- [ ] `whatsapp_webhook_events` (event_id UNIQUE) persist-before-ack + drain worker (Vercel cron OK for low volume; PRD §23.5 wants persistent worker — decide infra: Railway/Render/Fly vs Vercel+cron; **open decision D-3** in 07)
- [ ] `message_status_events` append-only history + precedence logic retained
- [ ] Connection entitlement hook: `connections.max` from plan (Phase 03 dependency; ship Phase 02 without enforcement, wire in Phase 03)
