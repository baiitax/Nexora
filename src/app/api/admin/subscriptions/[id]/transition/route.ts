// /api/admin/subscriptions/[id]/transition — force a lifecycle transition.
// Body: { toStatus, reason }. Legality is enforced by the DB RPC.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { transitionSubscription } from '@/lib/saas/lifecycle/subscriptions';
import { SUBSCRIPTION_STATUSES } from '@/lib/saas/types';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:transition:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      toStatus?: unknown;
      reason?: unknown;
    } | null;
    const toStatus = typeof body?.toStatus === 'string' ? body.toStatus : '';
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 280) : '';

    if (!(SUBSCRIPTION_STATUSES as readonly string[]).includes(toStatus)) {
      return NextResponse.json({ error: 'Unknown target status' }, { status: 400 });
    }
    if (!reason) {
      return NextResponse.json({ error: 'A reason is required for the audit trail' }, { status: 400 });
    }

    const db = serviceDb();
    const result = await transitionSubscription(db, {
      subscriptionId: id,
      toStatus: toStatus as (typeof SUBSCRIPTION_STATUSES)[number],
      reason,
      actorKind: 'platform_admin',
      actorUserId: ctx.userId,
    });
    if (!result.ok) {
      const illegal = /illegal transition/.test(result.error ?? '');
      return NextResponse.json({ error: result.error }, { status: illegal ? 409 : 400 });
    }
    return NextResponse.json({ subscription: result.subscription });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
