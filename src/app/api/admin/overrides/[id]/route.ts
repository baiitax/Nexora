// /api/admin/overrides/[id] — DELETE = revoke an override (soft).
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:overrides:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const db = serviceDb();
    const { data, error } = await db
      .from('entitlement_overrides')
      .update({ revoked_at: new Date().toISOString(), revoked_by: ctx.userId })
      .eq('id', id)
      .is('revoked_at', null)
      .select()
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    if (!data) {
      return NextResponse.json({ error: 'Override not found or already revoked' }, { status: 404 });
    }
    return NextResponse.json({ override: data });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
