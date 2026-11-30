// /api/admin/subscriptions/[id]/overrides — create an entitlement override
// for the org that owns this subscription.
// Body: { key, value, reason, expiresAt? }
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { parseValue } from '@/lib/saas/entitlements/resolve';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:overrides:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const key = typeof body?.key === 'string' ? body.key : '';
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 280) : '';
    const expiresAt =
      typeof body?.expiresAt === 'string' && body.expiresAt.trim()
        ? body.expiresAt
        : null;

    if (!key || !reason) {
      return NextResponse.json({ error: 'key and reason are required' }, { status: 400 });
    }
    if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
      return NextResponse.json({ error: 'expiresAt must be an ISO timestamp' }, { status: 400 });
    }

    const db = serviceDb();

    const { data: sub } = await db
      .from('subscriptions')
      .select('account_id')
      .eq('id', id)
      .maybeSingle();
    if (!sub) return NextResponse.json({ error: 'Subscription not found' }, { status: 404 });

    const { data: def } = await db
      .from('entitlement_definitions')
      .select('kind')
      .eq('key', key)
      .maybeSingle();
    if (!def) return NextResponse.json({ error: `Unknown entitlement key: ${key}` }, { status: 400 });

    const parsed = parseValue(body?.value, def.kind as 'limit' | 'capability');
    if (!parsed) {
      return NextResponse.json({ error: 'value does not match the entitlement kind' }, { status: 400 });
    }

    const { data, error } = await db
      .from('entitlement_overrides')
      .insert({
        account_id: sub.account_id,
        entitlement_key: key,
        value: parsed,
        reason,
        expires_at: expiresAt,
        created_by: ctx.userId,
      })
      .select()
      .single();
    if (error) {
      const conflict = /duplicate|unique|one_active/.test(error.message);
      return NextResponse.json(
        { error: conflict ? 'An active override already exists for that entitlement — revoke it first' : error.message },
        { status: conflict ? 409 : 400 },
      );
    }
    return NextResponse.json({ override: data }, { status: 201 });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
