// /api/admin/plans/[id]/prices — POST a new price for a plan.
// Phase 03 ships fixture catalog only; prices are created explicitly
// and validated here (minor units, ISO currency, one active per combo
// is enforced by the plan_prices_one_active partial unique index).
import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requirePlatformAdmin();
    const { id } = await params;

    const limit = await checkRateLimit(`admin:plans:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const currency = typeof body?.currency === 'string' ? body.currency.trim().toUpperCase() : '';
    const interval = body?.interval;
    const amountMinor = body?.amountMinor;
    const activate = body?.activate === true;

    if (!/^[A-Z]{3}$/.test(currency)) {
      return NextResponse.json({ error: 'currency must be an ISO-4217 code' }, { status: 400 });
    }
    if (interval !== 'month' && interval !== 'year') {
      return NextResponse.json({ error: 'interval must be month|year' }, { status: 400 });
    }
    if (
      typeof amountMinor !== 'number' ||
      !Number.isInteger(amountMinor) ||
      amountMinor < 0
    ) {
      return NextResponse.json(
        { error: 'amountMinor must be a non-negative integer (ISO minor units)' },
        { status: 400 },
      );
    }

    const db = serviceDb();
    const { data, error } = await db
      .from('plan_prices')
      .insert({
        plan_id: id,
        currency,
        interval,
        amount_minor: amountMinor,
        status: activate ? 'active' : 'draft',
      })
      .select()
      .single();
    if (error) {
      const conflict = /duplicate|unique|one_active/.test(error.message);
      return NextResponse.json(
        { error: conflict ? 'An active price already exists for that plan/currency/interval' : error.message },
        { status: conflict ? 409 : 400 },
      );
    }
    return NextResponse.json({ price: data }, { status: 201 });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
