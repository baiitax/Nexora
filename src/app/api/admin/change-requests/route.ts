// /api/admin/change-requests — GET the pending queue + recent settled.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { listPendingChangeRequests } from '@/lib/saas/lifecycle/change-requests';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = serviceDb();

    const pending = await listPendingChangeRequests(db, 100);

    const ids = [...new Set(pending.map((r) => r.account_id as string))];
    const { data: accounts } = ids.length
      ? await db.from('accounts').select('id, name').in('id', ids)
      : { data: [] as { id: string; name: string }[] };
    const accountById = new Map((accounts ?? []).map((a) => [a.id, a.name]));

    const planIds = [...new Set(pending.map((r) => r.target_plan_id as string | null).filter(Boolean))] as string[];
    const { data: plans } = planIds.length
      ? await db.from('plans').select('id, key, name').in('id', planIds)
      : { data: [] as { id: string; key: string; name: string }[] };
    const planById = new Map((plans ?? []).map((p) => [p.id, p]));

    const { data: recent } = await db
      .from('subscription_change_requests')
      .select('id, account_id, request_type, target_plan_id, status, reviewed_at, review_note, created_at')
      .neq('status', 'pending')
      .order('reviewed_at', { ascending: false })
      .limit(20);

    return NextResponse.json({
      pending: pending.map((r) => ({
        ...r,
        accountName: accountById.get(r.account_id as string) ?? null,
        targetPlan: r.target_plan_id ? planById.get(r.target_plan_id as string) ?? null : null,
      })),
      recent: recent ?? [],
    });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
