// ============================================================
// Usage metering — the ONLY write path for usage_counters is
// the atomic `apply_usage_event` RPC (see migration 063 §10).
// This module is a thin, typed wrapper plus a read path.
//
// Telemetry policy: metering failures are logged and reported,
// never silently swallowed; callers decide fail-open vs fail-closed
// via the `policy` argument. Hard plan limits are enforced BEFORE
// the action via `checkMonthly` (fail-closed); the post-action
// `recordUsage` is fail-open telemetry.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { currentMonthPeriodStart } from './periods';

export interface RecordUsageInput {
  accountId: string;
  entitlementKey: string;
  quantity?: number;
  source: string;
  idempotencyKey?: string | null;
  occurredAt?: Date;
  metadata?: Record<string, unknown>;
  /** 'open' (default): log on failure, don't throw. 'closed': throw. */
  policy?: 'open' | 'closed';
}

export interface RecordUsageResult {
  ok: boolean;
  /** Counter quantity after the event (or current quantity on replay). */
  quantity: number | null;
  /** True when the idempotency key matched an existing event. */
  replayed: boolean;
  error?: string;
}

export async function recordUsage(
  db: SupabaseClient,
  input: RecordUsageInput,
): Promise<RecordUsageResult> {
  const quantity = input.quantity ?? 1;
  const policy = input.policy ?? 'open';
  try {
    const { data, error } = await db.rpc('apply_usage_event', {
      p_account_id: input.accountId,
      p_entitlement_key: input.entitlementKey,
      p_quantity: quantity,
      p_source: input.source,
      p_idempotency_key: input.idempotencyKey ?? null,
      p_occurred_at: (input.occurredAt ?? new Date()).toISOString(),
      p_metadata: input.metadata ?? {},
    });
    if (error) throw new Error(error.message);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      ok: true,
      quantity: (row?.quantity as number) ?? null,
      replayed: Boolean(row?.replayed),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[saas] recordUsage failed', {
      accountId: input.accountId,
      key: input.entitlementKey,
      source: input.source,
      error: message,
    });
    if (policy === 'closed') throw err instanceof Error ? err : new Error(message);
    return { ok: false, quantity: null, replayed: false, error: message };
  }
}

export interface UsageSnapshot {
  entitlementKey: string;
  periodKind: 'month' | 'lifetime';
  periodStart: string;
  quantity: number;
}

/** Read the rolled-up counters for an org for the current UTC month. */
export async function getCurrentMonthSnapshot(
  db: SupabaseClient,
  accountId: string,
  keys: string[],
  now: Date = new Date(),
): Promise<UsageSnapshot[]> {
  if (keys.length === 0) return [];
  const periodStart = currentMonthPeriodStart(now);
  const { data, error } = await db
    .from('usage_counters')
    .select('entitlement_key, period_kind, period_start, quantity')
    .eq('account_id', accountId)
    .eq('period_kind', 'month')
    .eq('period_start', periodStart)
    .in('entitlement_key', keys);
  if (error) {
    console.error('[saas] snapshot read failed', { accountId, error: error.message });
    return keys.map((k) => ({
      entitlementKey: k,
      periodKind: 'month' as const,
      periodStart,
      quantity: 0,
    }));
  }
  const seen = new Map(
    (data ?? []).map((r) => [
      (r as { entitlement_key: string }).entitlement_key,
      (r as { quantity: number }).quantity,
    ]),
  );
  return keys.map((k) => ({
    entitlementKey: k,
    periodKind: 'month' as const,
    periodStart,
    quantity: seen.get(k) ?? 0,
  }));
}

export interface ApplyAdjustmentInput {
  accountId: string;
  entitlementKey: string;
  periodKind: 'month' | 'lifetime';
  periodStart: string;
  delta: number;
  reason: string;
  actorUserId?: string | null;
}

/** Platform-admin signed adjustment; atomically moves the counter. */
export async function applyAdjustment(
  db: SupabaseClient,
  input: ApplyAdjustmentInput,
): Promise<{ ok: boolean; quantity: number | null; error?: string }> {
  const { data, error } = await db.rpc('apply_usage_adjustment', {
    p_account_id: input.accountId,
    p_entitlement_key: input.entitlementKey,
    p_period_kind: input.periodKind,
    p_period_start: input.periodStart,
    p_delta: input.delta,
    p_reason: input.reason,
    p_actor_user_id: input.actorUserId ?? null,
  });
  if (error) {
    console.error('[saas] adjustment failed', { accountId: input.accountId, error: error.message });
    return { ok: false, quantity: null, error: error.message };
  }
  return { ok: true, quantity: (data as number) ?? null };
}
