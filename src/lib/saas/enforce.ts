// ============================================================
// Enforcement helpers for the module integrations.
//
// Pattern at every call site:
//   const gate = await guardMonthly(accountId, ENTITLEMENT_KEYS.messagesOutboundMonthly, 1, 'send')
//   if (!gate.allowed) return gate.response
//   ... do the work ...
//   meterUsage(accountId, ENTITLEMENT_KEYS.messagesOutboundMonthly, 1, 'send', `outbound:${waId}`)
//
// Doctrine:
//   - Default-deny. Any failure to resolve (missing catalog, DB error)
//     denies the action with 403 `entitlement_unresolvable`, never allows.
//   - Enforcement reads use the SERVICE ROLE: the caller's RLS scope
//     cannot see subscriptions (admin+ only) and an agent must not be
//     allowed/denied based on what their own role can read.
//   - Inbound WhatsApp webhook ingestion NEVER calls into this module.
//   - meterUsage is fire-and-forget telemetry (fail-open, logs on error).
// ============================================================

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { serviceDb } from './db';
import { resolveEntitlement, resolveEntitlements } from './entitlements/resolve';
import { capacityDecision, getMonthUsage } from './entitlements/limits';
import { recordUsage } from './usage/meter';
import type { CapacityDecision, EntitlementValue, MonthlyCheckDecision } from './types';

export type GateResult =
  | { allowed: true }
  | { allowed: false; response: NextResponse };

function entitlementDb(): SupabaseClient | null {
  try {
    return serviceDb();
  } catch (err) {
    console.error('[saas/enforce] service role unavailable — denying', err);
    return null;
  }
}

export function entitlementExceededResponse(input: {
  entitlement: string;
  limit: number | null;
  current: number;
  remaining?: number | null;
  requesting?: number;
}): NextResponse {
  return NextResponse.json(
    {
      error: 'Plan limit reached. Contact your administrator or request a plan change.',
      code: 'entitlement_exceeded',
      entitlement: input.entitlement,
      limit: input.limit,
      current: input.current,
      remaining: input.remaining ?? null,
      requesting: input.requesting ?? 1,
    },
    { status: 403 },
  );
}

function unresolvableResponse(entitlement: string): NextResponse {
  return NextResponse.json(
    {
      error: 'This feature is not enabled for your organization.',
      code: 'entitlement_unresolvable',
      entitlement,
    },
    { status: 403 },
  );
}

/** Capability gate (api.access, ai.enabled, flows.enabled). */
export async function guardCapability(
  accountId: string,
  key: string,
): Promise<GateResult> {
  const db = entitlementDb();
  if (!db) return { allowed: false, response: unresolvableResponse(key) };
  try {
    const resolved = await resolveEntitlement(db, accountId, key);
    if (resolved.kind !== 'capability') {
      console.error('[saas/enforce] guardCapability called on limit key', key);
      return { allowed: false, response: unresolvableResponse(key) };
    }
    const enabled = (resolved.value as { enabled: boolean }).enabled === true;
    if (!enabled) {
      return {
        allowed: false,
        response: NextResponse.json(
          {
            error: 'This feature is not included in your organization’s plan.',
            code: 'entitlement_exceeded',
            entitlement: key,
            enabled: false,
          },
          { status: 403 },
        ),
      };
    }
    return { allowed: true };
  } catch (err) {
    console.error('[saas/enforce] capability check failed — denying', { key, accountId, err });
    return { allowed: false, response: unresolvableResponse(key) };
  }
}

/** Monthly metered gate (messages.outbound.monthly, broadcasts.monthly, …). */
export async function guardMonthly(
  accountId: string,
  key: string,
  requesting = 1,
  _source?: string,
): Promise<GateResult> {
  const db = entitlementDb();
  if (!db) return { allowed: false, response: unresolvableResponse(key) };
  try {
    const resolved = await resolveEntitlement(db, accountId, key);
    if (resolved.kind !== 'limit') {
      console.error('[saas/enforce] guardMonthly called on capability key', key);
      return { allowed: false, response: unresolvableResponse(key) };
    }
    const { quantity, periodStart } = await getMonthUsage(db, accountId, key);
    const decision: MonthlyCheckDecision = {
      ...capacityDecision(resolved, quantity, requesting),
      limit: (resolved.value as { limit: number | null }).limit,
      periodStart,
    };
    if (!decision.allowed) {
      return {
        allowed: false,
        response: entitlementExceededResponse({
          entitlement: key,
          limit: decision.limit,
          current: decision.current,
          remaining: decision.remaining,
          requesting,
        }),
      };
    }
    return { allowed: true };
  } catch (err) {
    console.error('[saas/enforce] monthly check failed — denying', { key, accountId, err });
    return { allowed: false, response: unresolvableResponse(key) };
  }
}

/** Capacity gate with a caller-supplied live count (seats, connections, contacts, automations). */
export async function guardCapacity(
  accountId: string,
  key: string,
  current: number,
  requesting = 1,
): Promise<GateResult> {
  const db = entitlementDb();
  if (!db) return { allowed: false, response: unresolvableResponse(key) };
  try {
    const resolved = await resolveEntitlement(db, accountId, key);
    if (resolved.kind !== 'limit') {
      console.error('[saas/enforce] guardCapacity called on capability key', key);
      return { allowed: false, response: unresolvableResponse(key) };
    }
    const decision: CapacityDecision = capacityDecision(resolved, current, requesting);
    if (!decision.allowed) {
      return {
        allowed: false,
        response: entitlementExceededResponse({
          entitlement: key,
          limit: decision.limit,
          current: decision.current,
          remaining: decision.remaining,
          requesting,
        }),
      };
    }
    return { allowed: true };
  } catch (err) {
    console.error('[saas/enforce] capacity check failed — denying', { key, accountId, err });
    return { allowed: false, response: unresolvableResponse(key) };
  }
}

/** Fail-open metering. Never throws. */
export function meterUsage(
  accountId: string,
  key: string,
  quantity: number,
  source: string,
  idempotencyKey?: string | null,
  metadata?: Record<string, unknown>,
): void {
  const db = entitlementDb();
  if (!db) return; // logged inside entitlementDb
  void recordUsage(db, {
    accountId,
    entitlementKey: key,
    quantity,
    source,
    idempotencyKey: idempotencyKey ?? null,
    metadata,
    policy: 'open',
  });
}

/** For tests / diagnostics: resolve everything (never throws). */
export async function debugResolve(accountId: string): Promise<EntitlementValue[] | null> {
  const db = entitlementDb();
  if (!db) return null;
  try {
    const all = await resolveEntitlements(db, accountId);
    return Object.values(all).map((r) => r.value);
  } catch {
    return null;
  }
}
