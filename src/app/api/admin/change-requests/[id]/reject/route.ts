// /api/admin/change-requests/[id]/reject — reject a pending request.
// Body: { reviewNote }
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { rejectChangeRequest } from '@/lib/saas/lifecycle/change-requests';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:cr:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as { reviewNote?: unknown } | null;
    const reviewNote =
      typeof body?.reviewNote === 'string' ? body.reviewNote.trim().slice(0, 280) : '';
    if (!reviewNote) {
      return NextResponse.json({ error: 'reviewNote is required' }, { status: 400 });
    }

    const db = serviceDb();
    const result = await rejectChangeRequest(db, id, reviewNote, ctx.userId);
    if (!result.ok) {
      const conflict = /not found|not pending/.test(result.error ?? '');
      return NextResponse.json({ error: result.error }, { status: conflict ? 409 : 400 });
    }
    return NextResponse.json({ request: result.request });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
