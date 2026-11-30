# Phase 03 — Architecture

## Layers

```
┌─────────────────────────────────────────────────────────────────┐
│  063_saas_control_plane.sql  (source of truth: schema + RPCs)   │
│  entitlement_definitions · plans/prices/plan_entitlements        │
│  subscriptions · overrides · usage_* · trial_* · platform_admins │
└──────────────┬──────────────────────────────────┬───────────────┘
               │                                  │
        RPCs (SECURITY DEFINER)            direct reads (service role)
               │                                  │
┌──────────────▼──────────────────────────────────▼───────────────┐
│  src/lib/saas/                                                  │
│  entitlements/resolve.ts  — THE resolver (plan ⊕ overrides)     │
│  entitlements/limits.ts   — capacityDecision / monthly math     │
│  usage/meter.ts           — recordUsage → apply_usage_event RPC │
│  enforce.ts               — guardCapability / guardMonthly /    │
│                             guardCapacity / meterUsage          │
│  engine-outbound.ts       — engine-send allowance (flows/auto)  │
│  ai-credits.ts            — ai.enabled + ai.credits.monthly     │
│  lifecycle/*              — status machine + change requests    │
└──────────────┬──────────────────────────────────────────────────┘
               │  GateResult = { allowed:true } | { allowed:false, response }
┌──────────────▼──────────────────────────────────────────────────┐
│  Enforcement points (server-side, default-deny)                  │
│  routes / lib entry points — see 05-enforcement-points.md        │
└─────────────────────────────────────────────────────────────────┘
               │
┌──────────────▼──────────────────────────────────────────────────┐
│  UI pre-flights (UX only, never authoritative)                   │
│  /api/saas/check — GET capacity/capability check for the client  │
│  billing-panel (org Billing tab) · admin console (/admin)        │
└─────────────────────────────────────────────────────────────────┘
```

## Trust boundaries

1. **Enforcement reads never go through the caller's RLS scope.** Guard
   functions use the service-role client (`serviceDb()` in `src/lib/saas/db.ts`),
   because org members legitimately cannot read subscriptions/counters for
   other orgs — and an agent must not be allowed/denied based on what their
   own policies expose. If the service-role client cannot be constructed,
   every gate **denies** (`entitlement_unresolvable`).
2. **Org-facing reads** (Billing tab, `GET /api/saas/summary`) go through the
   caller's RLS client with `is_account_member(account_id, 'admin')` policies.
3. **Platform admins** (`platform_admins` table, `is_platform_admin()`) are
   platform-wide operators, not org roles. Every `/api/admin/*` route calls
   `requirePlatformAdmin()`; the admin UI hides itself, the API denies.
4. **The browser is untrusted.** UI pre-flights refuse early for UX; they are
   not enforcement. Server gates at the Meta-send entry points are the backstop.

## Data flow — one decision, end to end

Example: an automation sends a WhatsApp message via the Flows engine.

1. `engineSendText` calls `assertEngineOutboundAllowance(accountId, 'engine-text')`.
2. → `guardMonthly(messages.outbound.monthly, 1)`:
   `resolveEntitlement` loads in-flight subscription → plan values →
   overlays active overrides → folds malformed values to deny;
   `getMonthUsage` reads `usage_counters` for the current UTC month;
   `capacityDecision` compares (current + requesting ≤ limit, or
   `limit: null` = unlimited).
3. Denied → `Error(OUTBOUND_ALLOWANCE_ERROR)` → the flow step fails; the
   inbound thread still exists, nothing is sent.
4. Allowed → Meta send proceeds → `meterEngineOutbound` fire-and-forget →
   `recordUsage` → `apply_usage_event` RPC (atomic event insert + counter
   upsert, idempotent on `(account_id, idempotency_key)`).

## Why not DB triggers?

Capacity (seats/contacts/connections/active automations) depends on plan
resolution — expressing it in RLS `WITH CHECK` would duplicate the resolver
in SQL and diverge. Metered limits need a per-month counter, which triggers
could maintain but not gate (triggers can't cleanly refuse cross-table
decisions). Keeping enforcement in the app layer keeps one source of truth;
the accepted cost is documented in
[`13-limitations-and-followups.md`](./13-limitations-and-followups.md).

## Inbound webhook carve-out

`src/lib/whatsapp/webhook-processor.ts` and the webhook route never import
from `@/lib/saas/*`. Inbound ingestion is always allowed; a customer who
writes in is never silently dropped because the org exhausted its outbound
allowance. Tested in `verify-phase03.mjs` (no saas imports in the inbound
path) and by code review.

## Key resolution order (default-deny)

```
1. subscription in in-flight statuses (trialing|active|past_due|grace)
   → plan_entitlements[key]
2. entitlement_overrides WHERE revoked_at IS NULL
   AND (expires_at IS NULL OR expires_at > now())
   → override wins
3. else → denyAllValue(kind)     # {limit: 0} | {enabled: false}
4. malformed stored value → deny (source 'invalid') + log
5. unknown key → deny (source 'missing') + log
```

`past_due` and `grace` count as in-flight deliberately: a lapsed payment
should not insta-wedge an org mid-month — suspension is an explicit
operator/lifecycle action, not a payment signal (Phase 04 owns dunning).
