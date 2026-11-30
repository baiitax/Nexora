// /api/admin/usage/adjustments — POST a signed usage adjustment.
// Body: { accountId, entitlementKey, periodKind, periodStart, delta, reason }
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { applyAdjustment } from '@/lib/saas/usage/meter';
import { currentMonthPeriodStart } from '@/lib/saas/usage/periods';

export async function POST(request: Request) {
  try {
    const ctx = await requirePlatformAdmin();
    const limit = await checkRateLimit(`admin:adjust:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const accountId = typeof body?.accountId === 'string' ? body.accountId : '';
    const entitlementKey = typeof body?.entitlementKey === 'string' ? body.entitlementKey : '';
    const periodKind = body?.periodKind === 'lifetime' ? 'lifetime' : 'month';
    const delta = body?.delta;
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 280) : '';
    const periodStart =
      typeof body?.periodStart === 'string' && body.periodStart
        ? body.periodStart
        : currentMonthPeriodStart();

    if (!accountId || !entitlementKey || !reason) {
      return NextResponse.json({ error: 'accountId, entitlementKey and reason are required' }, { status: 400 });
    }
    if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0) {
      return NextResponse.json({ error: 'delta must be a non-zero integer' }, { status: 400 });
    }
    if (periodKind === 'month' && Number.isNaN(Date.parse(periodStart))) {
      return NextResponse.json({ error: 'periodStart must be an ISO timestamp' }, { status: 400 });
    }

    const db = serviceDb();
    const result = await applyAdjustment(db, {
      accountId,
      entitlementKey,
      periodKind,
      periodStart,
      delta,
      reason,
      actorUserId: ctx.userId,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({ ok: true, quantity: result.quantity });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
