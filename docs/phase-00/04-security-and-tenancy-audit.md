# 04 — Security & Tenancy Audit

Scope: authentication, authorization/RLS, credential protection, webhook integrity, auditability. Findings combine code review of `src/lib/**`, `src/app/api/**`, and migration review of `001–060`.

## Strengths (verified in code)

1. **Token encryption at rest** — `src/lib/whatsapp/encryption.ts`: AES-256-GCM (`<iv>:<ct>:<tag>`), 12-byte IVs, NIST-recommended; legacy AES-CBC rows decrypt-only with auto-detection; tampering fails hard. Applied to WhatsApp tokens and AI provider keys.
2. **Inbound webhook authenticity** — `webhook-signature.ts` + route: HMAC-SHA256 over raw body, constant-time compare, `META_APP_SECRET` may be a comma-separated list (setup B multi-app). Unknown/inactive connections rejected; `phone_number_id` routing.
3. **Webhook verification handshake** — GET `hub.challenge` accepted only if `verify_token` matches **some** account's stored token (multi-WABA doc §setup A).
4. **Service-role isolation** — `SUPABASE_SERVICE_ROLE_KEY` used only server-side (webhook, engine, /api/v1 auth); lazy admin client avoids build-time crashes; never shipped to browser (no `NEXT_PUBLIC_` prefix).
5. **Membership mutation control** — `enforce_profile_privilege_columns` trigger forbids direct changes to `profiles.account_id`/`account_role`; membership changes only via SECURITY DEFINER RPCs with role checks.
6. **Invitation hygiene** — token stored as SHA-256 hash; plaintext shown once; expiry; `accepted_at` single-use; optional `ALLOWED_INVITE_HOSTS` anti-phishing allow-list; ownership transfer RPC with locking.
7. **API keys** — hashed at rest, scoped, revocable, rotation supported; `/api/v1` scope enforcement (`api-keys/scopes.ts`) + tests.
8. **Outbound webhook safety** — SSRF guard (`webhooks/ssrf.ts`), HMAC signing, retry with backoff, delivery history (`webhook_endpoints`).
9. **Baseline headers** — HSTS, X-Content-Type-Options, X-Frame-Options DENY, Referrer-Policy, Permissions-Policy; CSP in report-only (should be enforced post-stabilisation).
10. **Rate limiting / input caps** — body-size-capped webhook reads (`webhook-body.ts`), pagination caps (`api/v1/pagination.ts`), per-conversation AI auto-reply cap.
11. **RLS everywhere** — 164 policies; settings-class writes admin+, operational agent+, reads viewer+.
12. **Race/idempotency hardening** — migrations 051–054, 058 (engine races, webhook status integrity), 037/038 (broadcast leases/resume), `pending_message_statuses` for out-of-order Meta callbacks with state-precedence logic (`message-status-sync.ts`).

## Weaknesses & gaps (mapped to PRD)

### W-1. Tenancy is single-membership (structural; PRD §4.3/§5.2)
`profiles.account_id` 1:1 + `accounts.owner_user_id` unique ⇒ a user cannot join org B while keeping org A. Every RLS policy and every service-role query path assumes exactly one `account_id` per user. **Fix:** `account_memberships(user_id, account_id, role, status, created_at)`; rewrite `is_account_member`; per-request **active organization** resolution (cookie + server validation); all queries parameterised by active org; cross-tenant FK checks. Phase 01 deliverable.

### W-2. Browser-supplied org context (PRD §4.3 “never treat browser org id as proof”)
Today there is no org selector at all; once introduced (Phase 01), the active org must be validated server-side on every request/route/realtime subscription, and switching must purge in-memory caches (React Query/SWR state, Supabase realtime channels). Design must include a `requireActiveMembership()` server helper used by route handlers + RSC data loaders.

### W-3. Roles are coarse enum (PRD §4.2/§4.4)
`owner|admin|agent|viewer` with hardcoded capability classes in SQL policies. PRD requires granular `resource.action` permissions + custom roles + departments (+ manager/sales/support/marketing presets). **Fix:** `roles`, `permissions`, `role_permissions`, `departments`, `department_memberships`; policies rewritten to `has_permission('contacts.create')`-style helpers; JWT custom claims (app_metadata) for low-latency checks + DB truth for enforcement.

### W-4. No platform-admin plane (PRD §4.1/§16)
No `platform_admins`, `audit_logs`, `support_access_grants`. Service-role key is all-powerful; nothing stops misuse except code discipline. **Fix (Phase 03):** separate `/platform` app surface, distinct auth claim or table, mandatory `reason` + time-boxed support grants, append-only `audit_logs` with correlation IDs, admin actions never expose conversation content without an active grant.

### W-5. No entitlement enforcement (PRD §15.6)
Nothing limits contacts/messages/AI spend by plan (impossible today — no plans exist). Direct API calls bypass any UI gating. **Fix (Phase 03/04):** `requireEntitlement('contacts.create')` / `checkUsage('ai.tokens', n)` server-side guards; usage events written transactionally with the operation; 402/403 with upgrade path.

### W-6. Inbound webhook does work in-request (PRD §8.5)
`webhook/route.ts` verifies then defers processing to `after()` with `maxDuration = 60`. Acceptable at low volume; violates “persist durably before ACK + queue” at scale; on Vercel, `after()` is best-effort. **Fix (Phase 02):** write `whatsapp_webhook_events` (event_id UNIQUE, payload, signature, status) synchronously, return 200, drain via worker/cron with retry + dead-letter.

### W-7. Meta App credentials are deployment-global (PRD §8.9)
`META_APP_ID` single value; `META_APP_SECRET` comma-list (signature OK), but app-scoped operations (image-header template media upload via Resumable Upload) and per-app webhook verification cannot differ per connection. `docs/multi-waba.md` documents this honestly. **Fix (Phase 02):** `whatsapp_connections.meta_app_id`, `meta_app_secret_cipher` per connection; connection-level subscribed_apps; keep env secret list only as fallback for legacy installs. Requires Meta App Review where embedded signup is used (PRD §8.4).

### W-8. CSP report-only; no MFA UI (PRD §22.2 optional MFA)
Supabase Auth supports TOTP MFA; WACRM doesn’t surface it. Phase 08: enforce for owners/platform admins (policy), optional for members. CSP: flip to enforcing after 2 clean report-only deploys.

### W-9. Storage tenancy
Avatars user-scoped; flow-media partially re-scoped to `account-<id>/` paths with policy checks (migration 055). Chat media mirror (023/039) — verify account-prefixing in Phase 01 audit grep; make **all** buckets org-prefixed with membership-checked policies.

### W-10. Secrets lifecycle
No key-rotation runbook; `ENCRYPTION_KEY` rotation orphans all ciphertext (documented in env example). Phase 09: documented rotation (re-encrypt script + dual-read window), plus backup/restore drill (PRD §23.4).

### W-11. Auditability of business events
Status changes, assignment, resolution are logged partially (`conversation` events tables?) but not as immutable `audit_logs` with actor/reason/correlation-id. Phase 03: unified audit writer used by invitations, role changes, WhatsApp connection CRUD, campaign approve/send, billing changes, org suspension, support access.

## Positive surprises vs PRD expectations
“Already done” items the PRD lists as requirements that WACRM genuinely satisfies: RLS on every table, hashed API keys, signed outbound webhooks w/ retries + SSRF guard, encrypted tokens, multi-WABA signature list, inbound BSUID/username support, broadcast leasing/resume, dashboard overview RPCs, public API with scopes, MCP read-only-by-default. **Preserve these; do not rewrite.**

## Mandatory Phase 01 security tests (from PRD §26.2)
Cross-tenant read/write on contacts/conversations/messages/deals; non-member org switch; removed-member access; viewer-cannot-send; browser-org-id spoof; cross-tenant FK rejection; invitation replay; membership under concurrent revoke. (See 07 §4.)
