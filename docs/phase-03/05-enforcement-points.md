# Phase 03 — Enforcement Points (the gate map)

Every server-side gate, its key, its deny behavior, and what it meters.
All gates are **default-deny** and read entitlements via the service-role
client in `src/lib/saas/enforce.ts`. "UI pre-flight" entries are UX only.

## Outbound WhatsApp — `messages.outbound.monthly`

| Point | File | Deny behavior | Metered |
|---|---|---|---|
| Dashboard send (inbox / contact send) | `src/lib/whatsapp/send-message.ts` (via `/api/whatsapp/send`, `/api/v1/messages`) | `SendMessageError('entitlement_exceeded', …, 403)` → route returns 403 before any Meta call | 1/accepted send, idempotency key `outbound:<waMessageId>` |
| Flows engine text/media/interactive | `src/lib/flows/meta-send.ts` (`engineSendText`, `engineSendMedia`, `sendInteractiveViaMeta`) | throws `OUTBOUND_ALLOWANCE_ERROR` before resolving Meta credentials; flow step fails | 1/accepted send |
| Automations engine text/template | `src/lib/automations/meta-send.ts` (`sendViaMeta`) | same throw; automation step fails | 1/accepted send |
| Automations interactive (delegates) | → flows `meta-send.ts` senders above | single gate at the flows layer | 1/accepted send |
| AI auto-reply outbound | → flows `engineSendText` | inbound still ingested; no reply sent; handoff NOTs triggered (thread waits for human) | 1/accepted send |
| Broadcast — legacy batch endpoint | `/api/whatsapp/broadcast` POST | 403 before **any** recipient is sent; request-scoped by `recipients.length` | actual sent count, key `broadcast:<userId>:<uuid>` |
| Broadcast — resume/backlog | `/api/whatsapp/broadcast/[id]/resume` POST | delivery claim released, 403 returned, zero sends | actual sent count from `deliverBroadcast` return |
| Broadcast — public API | `/api/v1/broadcasts` POST | 403 `limit_reached` before `createBroadcast` persists anything | planned recipients; plus `broadcasts.monthly` |
| Broadcast — dashboard fan-out | `src/hooks/use-broadcast-sending.ts` | pre-flight Step 1b: refuses campaign before any row is created; mid-run 403 stops the loop, leaves unsent recipients `pending` (resumable) | per batch at the Meta endpoint (recipients.length) |

Note: the legacy batch route is called once per ~100 recipients by the
dashboard wizard. It is deliberately **not** charged against
`broadcasts.monthly` (that meter is per campaign); only
`messages.outbound.monthly` applies there.

## AI — `ai.enabled` + `ai.credits.monthly`

| Point | File | Deny behavior | Metered |
|---|---|---|---|
| Agent draft suggestion | `/api/ai/draft` POST | 403 `entitlement_exceeded` before provider call | 1 credit/generation, source `ai-draft` |
| Agent playground | `/api/ai/playground` POST | 403 before provider call | 1 credit/generation, source `ai-playground` |
| Inbound AI auto-reply | `src/lib/ai/auto-reply.ts` | logs warn, skips generation; inbound message still lands in inbox | 1 credit/generation, source `ai-autoreply` |

1 generation = 1 credit. Token-weighted credits are an open decision —
see [`12-open-commercial-decisions.md`](./12-open-commercial-decisions.md).
Note: gate order is capability → rate limit → provider call; the auto-reply
path asserts allowance before the (expensive) retrieval+generation round.

## Capacity keys (live counts, not counters)

| Point | File | Count source | Deny behavior |
|---|---|---|---|
| Invite member (seats) | `/api/account/invitations` POST | active `account_memberships` + pending `account_invitations` | 403 `entitlement_exceeded` |
| Create contact (public API) | `/api/v1/contacts` POST | `contacts` live count (skipped when the phone already exists) | 403 `limit_reached` envelope |
| Create contact (UI) | `contact-form.tsx` pre-flight | `/api/saas/check` | toast, no insert |
| CSV import (contacts) | `import-modal.tsx` pre-flight | `/api/saas/check?requesting=N` | error before first insert |
| Create automation active | `/api/automations` POST (`is_active:true`) | active `automations` count | 403 |
| Activate automation | `/api/automations/[id]` PATCH (inactive→active only) | active `automations` count | 403, no writes |

## Capabilities / API access

| Point | File | Deny behavior |
|---|---|---|
| `/api/v1` — every route | `src/lib/auth/api-context.ts` (`requireApiKey`) | 403 `limit_reached` when `api.access` disabled or `api.calls.monthly` exhausted; throws `ApiError` → standard v1 envelope |
| Flows — create | `/api/flows` POST | 403 `entitlement_exceeded` |
| Flows — activate | `/api/flows/[id]/activate` POST (`status:'active'`) | 403; draft/archive stay open so a downgrade can't corrupt WIP |

`requireApiKey` meters **every authenticated v1 call** (1 call unit,
source `api`) AFTER the budget check passes. It does not run on inbound
webhooks (they carry no API key).

## Org-facing & admin SaaS surfaces

| Point | File | Access |
|---|---|---|
| `/api/saas/check` GET | `src/app/api/saas/check/route.ts` | any signed-in member; capacity/capability keys only (never metered/admin keys); live counts; no per-call metering |
| `/api/saas/summary` GET | `src/app/api/saas/summary/route.ts` | org admin+ (RLS + is_account_member) |
| `/api/saas/change-requests` POST/GET | `src/app/api/saas/change-requests/route.ts` | org admin+ ; insert is `pending`-only (RLS) |
| `/api/saas/cron/sweep-trials` POST | `src/app/api/saas/cron/sweep-trials/route.ts` | `x-cron-secret` header (not user auth) |
| `/api/admin/*` (plans, prices, subscriptions, overrides, trials, adjustments, change-requests, platform-admins) | `src/app/api/admin/*` | `requirePlatformAdmin()` — service role only |
| Admin UI | `src/app/(dashboard)/admin/*` | gated client-side AND by every API route |

## Deliberately NOT gated

- **Inbound WhatsApp webhook ingestion** — never gated by any allowance
  (doctrine; enforced by the absence of `@/lib/saas` imports in the webhook
  path; re-check on every deploy).
- **Usage telemetry** (`logAiUsage`, webhook status handlers) — never blocks.
- **Broadcast campaign creation via the dashboard** — the row insert happens
  in the browser under RLS; the server gate applies at the Meta-send
  endpoints (recipients) and the resume endpoint (backlog). See limitations.
- **AI `usage` read endpoint** (`/api/ai/usage`) — org-scoped BYO-key
  accounting, not an entitlement; left readable for admins.

## Deny-path observability

Every gate logs a structured line (`console.error/warn('[saas/enforce] …')`
or route-specific prefix) with `accountId`, key, and reason. `recordUsage`
failures are logged with `[saas] recordUsage failed`. No gate swallows a
deny silently — but note metering is fire-and-forget by design (fail-open
on telemetry, fail-closed on enforcement).
