// ============================================================
// Entitlement resolution — THE single authoritative resolver.
//
// Every feature gate in NEXORA must obtain its answer from
// `resolveEntitlements` / `resolveEntitlement`. Modules must NOT
// hardcode plan names, tier comparisons, or limit numbers.
//
// Resolution order (default-deny):
//   1. The org's in-flight subscription (trialing|active|past_due|grace)
//      contributes `plan_entitlements`.
//   2. Active `entitlement_overrides` (not revoked, not expired) win.
//   3. No resolvable value → deny ({limit: 0} / {enabled: false}).
//   4. Malformed stored values → deny, source 'invalid'.
//
// The combinator (`combineEntitlements`) is pure and unit-tested
// without a database; the loader (`resolveEntitlements`) is a thin
// Supabase wrapper around it.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  ENTITLEMENT_KINDS,
  ENTITLEMENT_KEYS,
  denyAllValue,
} from './catalogue';
import type {
  CapabilityValue,
  EntitlementKind,
  EntitlementValue,
  LimitValue,
  ResolvedEntitlement,
  ResolvedEntitlements,
  SubscriptionStatus,
} from '../types';
import { IN_FLIGHT_STATUSES } from '../types';

// ------------------------------------------------------------
// Parsing helpers
// ------------------------------------------------------------
export function parseLimitValue(raw: unknown): LimitValue | null {
  if (raw === null || typeof raw !== 'object') return null;
  const v = (raw as Record<string, unknown>).limit;
  if (v === null) return { limit: null }; // explicit unlimited
  if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) {
    return { limit: v };
  }
  return null;
}

export function parseCapabilityValue(raw: unknown): CapabilityValue | null {
  if (raw === null || typeof raw !== 'object') return null;
  const v = (raw as Record<string, unknown>).enabled;
  return typeof v === 'boolean' ? { enabled: v } : null;
}

export function parseValue(raw: unknown, kind: EntitlementKind): EntitlementValue | null {
  return kind === 'limit' ? parseLimitValue(raw) : parseCapabilityValue(raw);
}

// ------------------------------------------------------------
// Pure combinator
// ------------------------------------------------------------
export interface OverrideInput {
  entitlement_key: string;
  value: unknown;
  /** Pre-filtered by the caller: only active overrides are passed in. */
  active: boolean;
}

/**
 * Combine plan values + overrides into the effective map for one org.
 * `planValues` may be empty (no subscription) — everything denies.
 */
export function combineEntitlements(
  planValues: Record<string, unknown> | null,
  overrides: OverrideInput[],
): ResolvedEntitlements {
  const out: ResolvedEntitlements = {};
  const activeOverrides = new Map<string, unknown>();
  for (const o of overrides) {
    if (o.active) activeOverrides.set(o.entitlement_key, o.value);
  }

  for (const key of Object.values(ENTITLEMENT_KEYS)) {
    const kind = ENTITLEMENT_KINDS[key as keyof typeof ENTITLEMENT_KINDS];

    const overrideRaw = activeOverrides.get(key);
    if (overrideRaw !== undefined) {
      const parsed = parseValue(overrideRaw, kind);
      out[key] = parsed
        ? { key, kind, value: parsed, source: 'override' }
        : { key, kind, value: denyAllValue(kind), source: 'invalid' };
      continue;
    }

    const planRaw = planValues?.[key];
    if (planRaw !== undefined) {
      const parsed = parseValue(planRaw, kind);
      out[key] = parsed
        ? { key, kind, value: parsed, source: 'plan' }
        : { key, kind, value: denyAllValue(kind), source: 'invalid' };
      continue;
    }

    out[key] = { key, kind, value: denyAllValue(kind), source: 'none' };
  }
  return out;
}

// ------------------------------------------------------------
// DB loader
// ------------------------------------------------------------
export interface SubscriptionWithPlan {
  id: string;
  status: SubscriptionStatus;
  plan_id: string;
}

/** The org's in-flight subscription, or null. One row max (partial unique index). */
export async function getInFlightSubscription(
  db: SupabaseClient,
  accountId: string,
): Promise<SubscriptionWithPlan | null> {
  const { data, error } = await db
    .from('subscriptions')
    .select('id, status, plan_id')
    .eq('account_id', accountId)
    .in('status', [...IN_FLIGHT_STATUSES])
    .maybeSingle();
  if (error) {
    // Fail closed: an unreadable subscription must not widen access.
    console.error('[saas] subscription lookup failed for account', accountId, error.message);
    return null;
  }
  return (data as SubscriptionWithPlan | null) ?? null;
}

/** Plan entitlement values for a plan, keyed by entitlement key. */
export async function getPlanValues(
  db: SupabaseClient,
  planId: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await db
    .from('plan_entitlements')
    .select('entitlement_key, value')
    .eq('plan_id', planId);
  if (error) {
    console.error('[saas] plan_entitlements lookup failed for plan', planId, error.message);
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const row of data ?? []) {
    out[(row as { entitlement_key: string }).entitlement_key] =
      (row as { value: unknown }).value;
  }
  return out;
}

/** Active (unrevoked, unexpired) overrides for an org. */
export async function getActiveOverrides(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date(),
): Promise<OverrideInput[]> {
  const { data, error } = await db
    .from('entitlement_overrides')
    .select('entitlement_key, value, expires_at, revoked_at')
    .eq('account_id', accountId)
    .is('revoked_at', null);
  if (error) {
    console.error('[saas] overrides lookup failed for account', accountId, error.message);
    return [];
  }
  const nowIso = now.toISOString();
  return (data ?? [])
    .map((row) => {
      const r = row as {
        entitlement_key: string;
        value: unknown;
        expires_at: string | null;
      };
      const active = !r.expires_at || r.expires_at > nowIso;
      return { entitlement_key: r.entitlement_key, value: r.value, active };
    })
    .filter((o) => o.active);
}

/**
 * Resolve every catalogue entitlement for an org.
 * Never throws for "not found"; on unexpected errors every key denies.
 */
export async function resolveEntitlements(
  db: SupabaseClient,
  accountId: string,
): Promise<ResolvedEntitlements> {
  const sub = await getInFlightSubscription(db, accountId);
  const [planValues, overrides] = await Promise.all([
    sub ? getPlanValues(db, sub.plan_id) : Promise.resolve(null),
    getActiveOverrides(db, accountId),
  ]);
  return combineEntitlements(planValues, overrides);
}

export async function resolveEntitlement(
  db: SupabaseClient,
  accountId: string,
  key: string,
): Promise<ResolvedEntitlement> {
  const all = await resolveEntitlements(db, accountId);
  const known = (Object.values(ENTITLEMENT_KEYS) as string[]).includes(key);
  if (!known) {
    console.error('[saas] resolveEntitlement: unknown entitlement key', key);
    return { key, kind: 'limit', value: { limit: 0 }, source: 'invalid' };
  }
  return all[key];
}
