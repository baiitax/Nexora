// /api/admin/subscriptions — GET list (filter ?status=&fixture=),
// POST manual create (assign an active plan to an org).
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { createManualSubscription } from '@/lib/saas/lifecycle/subscriptions';
import { SUBSCRIPTION_STATUSES } from '@/lib/saas/types';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin();
    const db = serviceDb();
    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const limitParam = Number(searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 500) : 100;

    let query = db
      .from('subscriptions')
      .select(
        'id, account_id, plan_id, status, payment_status, source, trial_ends_at, current_period_end, cancel_at_period_end, created_at',
      )
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status && (SUBSCRIPTION_STATUSES as readonly string[]).includes(status)) {
      query = query.eq('status', status);
    }
    const { data, error } = await query;
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });

    // Join plan names in one extra query (avoids FK embed surprises).
    const planIds = [...new Set((data ?? []).map((r) => r.plan_id as string))];
    const { data: plans } = planIds.length
      ? await db.from('plans').select('id, key, name, is_fixture').in('id', planIds)
      : { data: [] as { id: string; key: string; name: string; is_fixture: boolean }[] };
    const planById = new Map((plans ?? []).map((p) => [p.id, p]));

    // Join org names for operator readability.
    const accountIds = [...new Set((data ?? []).map((r) => r.account_id as string))];
    const { data: accounts } = accountIds.length
      ? await db.from('accounts').select('id, name').in('id', accountIds)
      : { data: [] as { id: string; name: string }[] };
    const accountById = new Map((accounts ?? []).map((a) => [a.id, a.name]));

    const rows = (data ?? []).map((r) => ({
      ...r,
      plan: planById.get(r.plan_id as string) ?? null,
      accountName: accountById.get(r.account_id as string) ?? null,
    }));
    return NextResponse.json({ subscriptions: rows });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requirePlatformAdmin();
    const limit = await checkRateLimit(`admin:subs:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      accountId?: unknown;
      planId?: unknown;
    } | null;
    const accountId = typeof body?.accountId === 'string' ? body.accountId : '';
    const planId = typeof body?.planId === 'string' ? body.planId : '';
    if (!accountId || !planId) {
      return NextResponse.json({ error: 'accountId and planId are required' }, { status: 400 });
    }

    const db = serviceDb();
    const { data: account } = await db.from('accounts').select('id').eq('id', accountId).maybeSingle();
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    const { data: plan } = await db.from('plans').select('id, status').eq('id', planId).maybeSingle();
    if (!plan || plan.status !== 'active') {
      return NextResponse.json({ error: 'Plan not found or not active' }, { status: 400 });
    }

    const result = await createManualSubscription(db, {
      accountId,
      planId,
      createdBy: ctx.userId,
      source: 'manual',
    });
    if (!result.ok) {
      const conflict = /duplicate|unique|one_inflight/.test(result.error ?? '');
      return NextResponse.json(
        { error: conflict ? 'This org already has an in-flight subscription' : result.error },
        { status: conflict ? 409 : 400 },
      );
    }
    return NextResponse.json({ subscription: result.subscription }, { status: 201 });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
