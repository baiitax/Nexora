# Phase 03 — Usage Metering

## Write path (the only one)

```
guardMonthly(key, 1)              → decides; reads counters; never writes
   ... do the work ...
meterUsage(key, qty, source, idempotencyKey)   → fire-and-forget
   └─► recordUsage(db, {policy:'open'})
       └─► rpc apply_usage_event(...)
           ├─► INSERT usage_events ON CONFLICT (account_id, idempotency_key) DO NOTHING
           └─► INSERT usage_counters … ON CONFLICT (account_id, key, period_kind, period_start)
               DO UPDATE SET quantity = usage_counters.quantity + EXCLUDED.quantity
```

Properties that matter:

- **Atomic.** Event insert and counter upsert happen in one function call —
  a crash between them is impossible at the statement level, and the counter
  is `quantity + EXCLUDED.quantity`, so concurrent transactions never lose
  increments (Postgres row lock on the counter PK).
- **Idempotent.** Replaying the same `(account_id, idempotency_key)` inserts
  no event and returns the current counter with `replayed = true`. Callers
  use Meta's `wa_message_id` (`outbound:<id>`), broadcast ids, or UUIDs.
  Note the idempotency scope is per-account, NOT per (account, key,
  idempotency_key) — never reuse one key across two entitlements.
- **Honest quantity.** Meters record what Meta accepted (or what was
  generated), not what was attempted. Failed sends / denied generations
  consume nothing.
- **UTC calendar month.** `date_trunc('month', occurred_at AT TIME ZONE 'UTC')`.
  `period_kind='lifetime'` exists in the schema for future lifetime meters;
  nothing writes lifetime counters yet.
- **Metering failures never block.** `recordUsage` logs
  `[saas] recordUsage failed` and returns `{ok:false}`; enforcement never
  calls it for admission control.

## Read path

`getMonthUsage(db, accountId, key)` (in `entitlements/limits.ts`) reads
`usage_counters` for the current UTC month (PK lookup). If no row exists:
quantity 0. `guardMonthly` then compares `current + requesting ≤ limit`.
`limit: null` → unlimited (allowed, current still reported).

## Capacity vs metered

| | Capacity (limit) | Metered (limit) |
|---|---|---|
| Gate | caller supplies live count (`guardCapacity`) | counter lookup (`guardMonthly`) |
| Examples | seats, contacts, connections, automations.active | messages/mo, broadcasts/mo, ai.credits/mo, api.calls/mo |
| Drift | none (counts are live) | monotonic; corrections via adjustments only |

## Adjustments

`apply_usage_adjustment(account, key, period_kind, period_start, delta, reason, created_by)`:

- `delta <> 0` enforced, `reason` mandatory.
- Writes `usage_adjustments` + counter upsert in one transaction.
- Callable by service role or platform admin; org members have no EXECUTE
  path to mutate counters (RLS + the internal auth check).
- Use for: refunds after a provider incident, granting make-good credits,
  correcting a double-counted batch. Always pair with a ticket reference in
  `reason`.

## What is NOT metered (yet)

- Storage / media bytes (no entitlement key defined).
- Per-seat activity (seats are capacity, not a meter).
- Inbound messages (free by design).
- `ai_usage_log` remains the BYO-provider token ledger; `ai.credits.monthly`
  is the entitlement meter — 1 generation = 1 credit (fixture policy).

## PII policy

`metadata` carries operation context only (e.g. `conversation_id`,
`message_id`). No message content, no contact phone numbers, no email
addresses. Review any new `meterUsage(…, metadata)` call against this rule.

## Reconciliation query (ops)

```sql
-- events vs counter drift (should be identical per month)
SELECT e.account_id, e.entitlement_key,
       sum(e.quantity) AS events_qty,
       c.quantity      AS counter_qty
FROM usage_events e
JOIN usage_counters c
  ON c.account_id = e.account_id
 AND c.entitlement_key = e.entitlement_key
 AND c.period_kind = 'month'
 AND c.period_start = date_trunc('month', e.occurred_at AT TIME ZONE 'UTC')
GROUP BY 1, 2, c.quantity
HAVING sum(e.quantity) <> c.quantity;
```
