// ============================================================
// /api/saas/check — lightweight entitlement pre-check for the UI.
//
//   GET /api/saas/check?key=contacts.max&requesting=1
//   → { allowed, limit, current, remaining, capacity: true }
//
// AUTH: any signed-in member of the org may probe capacity for
// their own org (resolution is service-side; the answer reveals
// only counts they could compute themselves). RATE LIMIT:
// 30 requests/min per user+account (RATE_LIMITS.saasCheck) — the
// route is read-only but does a live COUNT, so it is not free.
// Allowlist of CAPACITY keys only — metered keys are decided at
// execution time, capability keys are answered by the same endpoint
// with { allowed: boolean }.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { ENTITLEMENT_KEYS, ENTITLEMENT_KINDS } from '@/lib/saas/entitlements/catalogue';
import {
  checkCapacity,
  checkCapability,
} from '@/lib/saas/entitlements/limits';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const CAPACITY_KEYS = new Set(
  Object.entries(ENTITLEMENT_KINDS)
    .filter(([, kind]) => kind === 'limit')
    .map(([key]) => key),
);

const CAPABILITY_KEYS = new Set(
  Object.entries(ENTITLEMENT_KINDS)
    .filter(([, kind]) => kind === 'capability')
    .map(([key]) => key),
);

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const rl = await checkRateLimit(
      `saas-check:${ctx.accountId}:${ctx.userId}`,
      RATE_LIMITS.saasCheck,
    );
    if (!rl.success) return rateLimitResponse(rl);

    const { searchParams } = new URL(request.url);
    const key = searchParams.get('key') ?? '';
    const requestingRaw = Number(searchParams.get('requesting') ?? '1');
    const requesting =
      Number.isInteger(requestingRaw) && requestingRaw >= 1 ? Math.min(requestingRaw, 1000) : 1;

    const known = (Object.values(ENTITLEMENT_KEYS) as string[]).includes(key);
    if (!known) {
      return NextResponse.json({ error: 'Unknown entitlement key' }, { status: 400 });
    }

    const db = serviceDb();

    if (CAPABILITY_KEYS.has(key)) {
      const { enabled, source } = await checkCapability(db, ctx.accountId, key);
      return NextResponse.json({ allowed: enabled, enabled, source, capability: true });
    }

    if (!CAPACITY_KEYS.has(key)) {
      return NextResponse.json({ error: 'Only capacity/capability keys are checkable' }, { status: 400 });
    }

    // Live count needs an account-scoped COUNT — each model backs its own.
    const count = await liveCount(db, ctx.accountId, key);
    const decision = await checkCapacity(db, ctx.accountId, key, count, requesting);
    return NextResponse.json({
      allowed: decision.allowed,
      limit: decision.limit,
      current: decision.current,
      remaining: decision.remaining,
      source: decision.source,
      capacity: true,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

async function liveCount(
  db: import('@supabase/supabase-js').SupabaseClient,
  accountId: string,
  key: string,
): Promise<number> {
  const head = { count: 'exact' as const, head: true };
  switch (key) {
    case ENTITLEMENT_KEYS.contactsMax:
      return (await db.from('contacts').select('id', head).eq('account_id', accountId)).count ?? 0;
    case ENTITLEMENT_KEYS.teamSeatsMax:
      return (
        (await db.from('account_memberships').select('id', head).eq('account_id', accountId).eq('status', 'active')).count ?? 0
      );
    case ENTITLEMENT_KEYS.whatsappConnectionsMax:
      return (
        (await db.from('whatsapp_connections').select('id', head).eq('account_id', accountId).in('status', ['active', 'degraded', 'pending'])).count ?? 0
      );
    case ENTITLEMENT_KEYS.automationsActiveMax:
      return (
        (await db.from('automations').select('id', head).eq('account_id', accountId).eq('is_active', true)).count ?? 0
      );
    default:
      return 0;
  }
}
