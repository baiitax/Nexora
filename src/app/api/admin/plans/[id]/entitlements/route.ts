// /api/admin/plans/[id]/entitlements — PUT a single entitlement value.
// Body: { key: string, value: { limit: number|null } | { enabled: boolean } }
// The value is validated against the catalogue kind — never trusted.
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { parseValue } from '@/lib/saas/entitlements/resolve';

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:plans:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      key?: unknown;
      value?: unknown;
    } | null;
    const key = typeof body?.key === 'string' ? body.key : '';
    if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400 });

    const db = serviceDb();
    const { data: def } = await db
      .from('entitlement_definitions')
      .select('kind')
      .eq('key', key)
      .maybeSingle();
    if (!def) {
      return NextResponse.json({ error: `Unknown entitlement key: ${key}` }, { status: 400 });
    }
    const kind = def.kind as 'limit' | 'capability';
    const parsed = parseValue(body?.value, kind);
    if (!parsed) {
      return NextResponse.json(
        {
          error:
            kind === 'limit'
              ? 'value must be {"limit": <non-negative integer>} or {"limit": null} for unlimited'
              : 'value must be {"enabled": true|false}',
        },
        { status: 400 },
      );
    }

    const { error } = await db
      .from('plan_entitlements')
      .upsert(
        { plan_id: id, entitlement_key: key, value: parsed },
        { onConflict: 'plan_id,entitlement_key' },
      );
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ ok: true, key, value: parsed });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
