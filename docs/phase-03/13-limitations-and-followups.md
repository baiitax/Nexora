# Phase 03 — Limitations & Follow-ups

Honest list of what Phase 03 does **not** solve. Each entry: impact, why,
fix.

## L1 — Client-side inserts bypass entitlement gates
Contact creation (`contact-form`, CSV import) and broadcast-row creation
insert directly from the browser under RLS. The UI pre-flights call
`/api/saas/check` (authoritative count + limit), but a crafted client could
still insert: no server code runs. **Impact:** contacts.max is advisory for
the browser path. **Why:** these paths predate server-side creation
routes; moving them is a refactor with UX implications. **Fix:** consolidate
creation into server routes that call `guardCapacity` (same pattern as
`/api/v1/contacts`), or a `SECURITY DEFINER` capacity check wired into an
RLS `WITH CHECK`.

## L2 — Broadcast "campaign" metering is v1-only
`broadcasts.monthly` is consumed by `/api/v1/broadcasts` only. The dashboard
wizard meters `messages.outbound.monthly` per recipient (correct for billing)
but never consumes a broadcast-campaign credit. See open decision #7.

## L3 — Resume metering is approximate
`/api/whatsapp/broadcast/[id]/resume` meters `plan.planned.length` checked up
front, and meters actual sent after delivery (idempotent per pass). A resume
pass over 800 pending with 10 failing mid-run bills 790 — correct. But the
*check* uses planned size, so a pass started at the quota edge may be denied
even though a few would fail anyway. Intentional (fail-closed bias).

## L4 — Engine allowance failures surface as step errors
When the outbound allowance is exhausted, engine sends throw and the flow /
automation step is marked failed with a generic provider error containing
`OUTBOUND_ALLOWANCE_ERROR` text. There is no dedicated "quota exhausted" step
status yet, so operators grep logs. **Fix:** dedicated error code + UI badge
(Phase 04 candidates).

## L5 — No DB-level capacity backstop
All enforcement lives in the app layer (see architecture). Direct SQL access
can insert rows freely — acceptable, since production access is operational,
not tenant-facing.

## L6 — `/api/saas/check` reveals org counts to any org member
Any member (viewer+) can read contacts/seats/connections/active-automation
counts for their org. By design (UI needs it; the data is not secret within
an org). Rate limiting is absent — queries are PK/indexed and cheap.
**Fix if abused:** cache headers + per-user rate limit.

## L7 — Service-role blast radius
All gates deny when the service-role key is missing/invalid. Good for safety,
bad for availability: one misconfigured deploy takes out outbound sending
*and* the whole `/api/v1`. Documented in runbook; alert on the log line.

## L8 — Concurrency across gate and meter
`guardMonthly` then `meterUsage` is check-then-act. Two concurrent requests
can both pass at `limit - 1` and both send (overshoot by 1 per request racing
at the edge). The atomic counter means metering is exact; only admission is
best-effort at the boundary. This is standard for quota systems; noted for
completeness.

## L9 — Metering idempotency scope
`usage_events` idempotency is `(account_id, idempotency_key)` — not
per-key-type. A future caller reusing a key across entitlement keys would
silently drop one event (replay). Current callers use unique prefixes;
verifier covers replay behavior.

## L10 — Toolchain
- `npx vitest run` without `--reporter=tap` crashes on failures with
  `TypeError: Map.groupBy is not a function` (Node runtime) and masks the
  summary. Use `npx vitest run --reporter=tap | grep '^not ok'`.
- Build (`next build`) not part of the exit-gate criteria; validated:
  tsc · eslint · vitest · scratch PG. See validation-report.
- Migration 063 verified against embedded scratch PG 15/16-compatible
  harness only — **it has never touched a real database.** RLS behavior on
  the hosted platform (pooling, `auth.uid()` under PostgREST) is exercised
  only through the scratch harness's emulation.

## L11 — WhatsApp connections max has no enforcement point
Nothing in the codebase creates `whatsapp_connections` rows (Phase 02 shipped
resolution + state machine; onboarding UI/route is absent). When the creation
path lands, it MUST call `guardCapacity(whatsappConnectionsMax, …)` — ticket
filed here in the docs so it isn't lost.

## L12 — Suspended/removed members & invitations
Seats count active memberships + pending invites; a removed member's pending
invite (if any) is correctly excluded; suspending a member frees their seat
for new invites — intended, but flag to product if surprises arise.
