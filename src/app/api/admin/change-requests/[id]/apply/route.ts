// /api/admin/change-requests/[id]/apply — approve & apply atomically.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { applyChangeRequest } from '@/lib/saas/lifecycle/change-requests';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:cr:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const db = serviceDb();
    const result = await applyChangeRequest(db, id, ctx.userId);
    if (!result.ok) {
      const conflict = /only pending|not found/.test(result.error ?? '');
      return NextResponse.json({ error: result.error }, { status: conflict ? 409 : 400 });
    }
    return NextResponse.json({ request: result.request });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
