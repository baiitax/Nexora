// /api/admin/subscriptions/[id] — detail: subscription + plan +
// history + live overrides + current-month counters.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await requirePlatformAdmin();
    const { id } = await params;
    const db = serviceDb();

    const { data: sub, error } = await db
      .from('subscriptions')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    if (!sub) return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });

    const [planRes, historyRes, overridesRes, countersRes, accountRes] = await Promise.all([
      db.from('plans').select('id, key, name, is_fixture').eq('id', sub.plan_id).maybeSingle(),
      db.from('subscription_history').select('*').eq('subscription_id', id).order('created_at', { ascending: false }).limit(50),
      db.from('entitlement_overrides').select('*').eq('account_id', sub.account_id).order('created_at', { ascending: false }),
      db.from('usage_counters').select('*').eq('account_id', sub.account_id).eq('period_kind', 'month').order('period_start', { ascending: false }).limit(24),
      db.from('accounts').select('id, name').eq('id', sub.account_id).maybeSingle(),
    ]);

    return NextResponse.json({
      subscription: sub,
      plan: planRes.data ?? null,
      account: accountRes.data ?? null,
      history: historyRes.data ?? [],
      overrides: overridesRes.data ?? [],
      counters: countersRes.data ?? [],
    });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
