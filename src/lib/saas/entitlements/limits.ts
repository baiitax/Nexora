// ============================================================
// Enforcement primitives — capacity decisions for `max`
// entitlements and monthly meters for `*.monthly` entitlements.
//
// Two distinct enforcement styles (both default-deny):
//
//   CAPACITY (contacts.max, team.seats.max, whatsapp.connections.max,
//   automations.active.max): the current count is authoritative at
//   decision time — resolve limit, take `current`, allow iff
//   current + requesting <= limit (or limit is null = unlimited).
//
//   METER (messages.outbound.monthly, broadcasts.monthly,
//   ai.credits.monthly, api.calls.monthly): the persisted
//   `usage_counters` row for the UTC month is the decision input;
//   it only ever moves via the atomic `apply_usage_event` RPC.
//
// Concurrency note: pre-checks are advisory under races (two requests
// can both pass). Hardening for counters comes from the atomic RPC
// increment and the DB `CHECK (quantity >= 0)`; for capacity keys the
// ceiling can transiently overshoot by the in-flight delta — documented
// in docs/phase-03/10-concurrency-and-limits.md. The UI and API surface
// the limit and remaining so operators can reconcile.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { resolveEntitlement } from './resolve';
import { currentMonthPeriodStart } from '../usage/periods';
import type {
  CapacityDecision,
  LimitValue,
  MonthlyCheckDecision,
  ResolvedEntitlement,
} from '../types';

export function capacityDecision(
  resolved: ResolvedEntitlement,
  current: number,
  requesting = 1,
): CapacityDecision {
  const value = resolved.value as LimitValue;
  const limit = value.limit;
  const allowed = limit === null || current + requesting <= limit;
  return {
    allowed,
    limit,
    current,
    requesting,
    remaining: limit === null ? null : Math.max(0, limit - current),
    source: resolved.source,
    entitlementKey: resolved.key,
  };
}

/** Capacity check against a caller-supplied live count. */
export async function checkCapacity(
  db: SupabaseClient,
  accountId: string,
  key: string,
  current: number,
  requesting = 1,
): Promise<CapacityDecision> {
  const resolved = await resolveEntitlement(db, accountId, key);
  return capacityDecision(resolved, current, requesting);
}

/** Current UTC-month counter quantity (0 when no counter row exists). */
export async function getMonthUsage(
  db: SupabaseClient,
  accountId: string,
  key: string,
  now: Date = new Date(),
): Promise<{ quantity: number; periodStart: string }> {
  const periodStart = currentMonthPeriodStart(now);
  const { data, error } = await db
    .from('usage_counters')
    .select('quantity')
    .eq('account_id', accountId)
    .eq('entitlement_key', key)
    .eq('period_kind', 'month')
    .eq('period_start', periodStart)
    .maybeSingle();
  if (error) {
    // Fail closed: an unreadable counter must not reset the budget.
    console.error('[saas] counter lookup failed', { accountId, key, error: error.message });
    return { quantity: Number.MAX_SAFE_INTEGER, periodStart };
  }
  return { quantity: (data?.quantity as number) ?? 0, periodStart };
}

/** Monthly-meter check: would `requesting` more units stay within the plan? */
export async function checkMonthly(
  db: SupabaseClient,
  accountId: string,
  key: string,
  requesting = 1,
  now: Date = new Date(),
): Promise<MonthlyCheckDecision> {
  const resolved = await resolveEntitlement(db, accountId, key);
  const value = resolved.value as LimitValue;
  const { quantity, periodStart } = await getMonthUsage(db, accountId, key, now);
  const decision = capacityDecision(resolved, quantity, requesting);
  return { ...decision, limit: value.limit, periodStart };
}

/** Capability check. */
export async function checkCapability(
  db: SupabaseClient,
  accountId: string,
  key: string,
): Promise<{ enabled: boolean; source: string }> {
  const resolved = await resolveEntitlement(db, accountId, key);
  const enabled =
    resolved.kind === 'capability'
      ? (resolved.value as { enabled: boolean }).enabled
      : false;
  return { enabled, source: resolved.source };
}
