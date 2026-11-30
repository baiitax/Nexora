// ============================================================
// /api/admin/plans — GET the full catalogue (plans + prices +
// entitlements), POST to create a new DRAFT plan.
// Fixture plans are marked is_fixture; nothing here invents
// commercial truth — prices are created explicitly via /[id].
// ============================================================

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = serviceDb();

    const [plans, prices, entitlements, definitions] = await Promise.all([
      db.from('plans').select('id, key, name, description, status, is_fixture, sort_order, created_at').order('sort_order'),
      db.from('plan_prices').select('id, plan_id, currency, interval, amount_minor, tax_inclusive, status'),
      db.from('plan_entitlements').select('plan_id, entitlement_key, value'),
      db.from('entitlement_definitions').select('key, kind, unit, name, description').order('key'),
    ]);

    return NextResponse.json({
      plans: plans.data ?? [],
      prices: prices.data ?? [],
      planEntitlements: entitlements.data ?? [],
      definitions: definitions.data ?? [],
    });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requirePlatformAdmin();
    const limit = await checkRateLimit(`admin:plans:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      key?: unknown;
      name?: unknown;
      description?: unknown;
      sortOrder?: unknown;
    } | null;

    const key = typeof body?.key === 'string' ? body.key.trim().toLowerCase() : '';
    const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const description =
      typeof body?.description === 'string' ? body.description.trim().slice(0, 500) : '';
    const sortOrder =
      typeof body?.sortOrder === 'number' && Number.isFinite(body.sortOrder)
        ? Math.trunc(body.sortOrder)
        : 100;

    if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(key)) {
      return NextResponse.json(
        { error: 'key must be slug-like: lowercase letters, digits, - and _ (2–64 chars)' },
        { status: 400 },
      );
    }
    if (!name) return NextResponse.json({ error: 'name is required' }, { status: 400 });

    const db = serviceDb();
    const { data, error } = await db
      .from('plans')
      .insert({ key, name, description, sort_order: sortOrder, status: 'draft', is_fixture: true })
      .select()
      .single();
    if (error) {
      const conflict = /duplicate|unique/.test(error.message);
      return NextResponse.json(
        { error: conflict ? 'A plan with that key already exists' : error.message },
        { status: conflict ? 409 : 400 },
      );
    }
    return NextResponse.json({ plan: data }, { status: 201 });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
