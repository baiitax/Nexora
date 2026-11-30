// ============================================================
// /api/saas/cron/sweep-trials — scheduled trial expiry.
// Requires the shared secret via the `x-cron-secret` header
// (matches SAAS_CRON_SECRET), same pattern as automations/flows.
// Intended for Vercel Cron / an external pinger; NOT user-facing.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { serviceDb } from '@/lib/saas/db';
import { sweepExpiredTrials } from '@/lib/saas/lifecycle/trials';

export async function GET(request: Request) {
  const expected = process.env.SAAS_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'SAAS_CRON_SECRET not configured' }, { status: 503 });
  }
  const supplied = request.headers.get('x-cron-secret') ?? '';
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = serviceDb();
  const result = await sweepExpiredTrials(db);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 500 });
  }
  return NextResponse.json({ ok: true, expired: result.expired });
}
