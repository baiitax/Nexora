// ============================================================
// /api/saas/change-requests — org-facing change requests.
//
//   GET  — the caller's org's requests (admin+).
//   POST — file a new pending request (admin+).
//          { requestType, targetPlanId?, note? }
//
// The DB policy (063) is the final gate: pending-only, own org,
// admin+, requested_by = caller. This route adds validation,
// rate limiting and a clean error envelope on top.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { createClient } from '@/lib/supabase/server';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { listChangeRequests, requestChange } from '@/lib/saas/lifecycle/change-requests';
import { getInFlightSubscriptionRow } from '@/lib/saas/lifecycle/subscriptions';

const REQUEST_TYPES = ['upgrade', 'downgrade', 'cancel', 'reactivate'] as const;
type RequestType = (typeof REQUEST_TYPES)[number];

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const supabase = await createClient();
    const requests = await listChangeRequests(supabase, ctx.accountId, 20);
    return NextResponse.json({ requests });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const limit = await checkRateLimit(`saas:change:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      requestType?: unknown;
      targetPlanId?: unknown;
      note?: unknown;
    } | null;

    const requestType = body?.requestType as RequestType;
    if (!REQUEST_TYPES.includes(requestType)) {
      return NextResponse.json({ error: 'requestType must be one of upgrade|downgrade|cancel|reactivate' }, { status: 400 });
    }
    const needsPlan = requestType === 'upgrade' || requestType === 'downgrade';
    const targetPlanId = typeof body?.targetPlanId === 'string' ? body.targetPlanId : null;
    if (needsPlan && !targetPlanId) {
      return NextResponse.json({ error: 'targetPlanId is required for plan changes' }, { status: 400 });
    }
    const note =
      typeof body?.note === 'string' ? body.note.slice(0, 500) : null;

    const supabase = await createClient();
    const subscription = await getInFlightSubscriptionRow(supabase, ctx.accountId);
    if (!subscription) {
      return NextResponse.json({ error: 'No in-flight subscription for this org' }, { status: 409 });
    }

    // Sanity: target plan must be an active, non-fixture… (fixtures allowed while catalog is a fixture)
    if (targetPlanId) {
      const { data: plan } = await supabase
        .from('plans')
        .select('id, status')
        .eq('id', targetPlanId)
        .maybeSingle();
      if (!plan || plan.status !== 'active') {
        return NextResponse.json({ error: 'Target plan is not available' }, { status: 400 });
      }
    }

    const result = await requestChange(supabase, {
      accountId: ctx.accountId,
      subscriptionId: subscription.id,
      requestType,
      targetPlanId,
      requestedBy: ctx.userId,
      note,
    });
    if (!result.ok) {
      const conflict = /duplicate|unique|one_pending/.test(result.error ?? '');
      return NextResponse.json(
        { error: conflict ? 'A change request is already pending for this subscription' : (result.error ?? 'Failed to file request') },
        { status: conflict ? 409 : 400 },
      );
    }
    return NextResponse.json({ request: result.request }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
