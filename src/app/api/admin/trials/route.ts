// /api/admin/trials — GET policies + recent trial history (all orgs).
// POST { action: 'sweep' } — manually run the expired-trial sweep.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { listTrialPolicies, sweepExpiredTrials } from '@/lib/saas/lifecycle/trials';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = serviceDb();

    const [policies, history] = await Promise.all([
      listTrialPolicies(db),
      db
        .from('trial_history')
        .select('id, account_id, trial_policy_id, started_at, ends_at, outcome, created_at')
        .order('created_at', { ascending: false })
        .limit(50),
    ]);

    return NextResponse.json({ policies, history: history.data ?? [] });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requirePlatformAdmin();
    const limit = await checkRateLimit(`admin:trials:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
    if (body?.action !== 'sweep') {
      return NextResponse.json({ error: "Unknown action; expected 'sweep'" }, { status: 400 });
    }

    const db = serviceDb();
    const result = await sweepExpiredTrials(db);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({ ok: true, expired: result.expired });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
