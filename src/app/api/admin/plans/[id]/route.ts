// /api/admin/plans/[id] — PATCH descriptive fields + status.
// Entitlement values go through ./entitlements (validated by kind).
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const STATUSES = ['draft', 'active', 'retired'] as const;

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:plans:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: 'Body required' }, { status: 400 });

    const patch: Record<string, unknown> = {};
    if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 80);
    if (typeof body.description === 'string') patch.description = body.description.slice(0, 500);
    if (typeof body.status === 'string' && (STATUSES as readonly string[]).includes(body.status)) {
      patch.status = body.status;
    }
    if (typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)) {
      patch.sort_order = Math.trunc(body.sortOrder);
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'No updatable fields provided' }, { status: 400 });
    }

    const db = serviceDb();
    const { data, error } = await db
      .from('plans')
      .update(patch)
      .eq('id', id)
      .select()
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    if (!data) return NextResponse.json({ error: 'Plan not found' }, { status: 404 });
    return NextResponse.json({ plan: data });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
