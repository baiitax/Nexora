// ============================================================
// /api/admin/summary — headline counts for the admin overview.
// Reads cross-org with the service role after the platform-admin
// gate; the response is aggregate counts only, no org PII.
// ============================================================

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, adminErrorResponse } from '@/lib/saas/require-admin';
import { serviceDb } from '@/lib/saas/db';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = serviceDb();

    const head = (table: string) =>
      db.from(table).select('id', { count: 'exact', head: true });

    const [inflight, trialing, pastDue, pendingRequests, fixtureSubs, overrides] =
      await Promise.all([
        head('subscriptions').in('status', ['trialing', 'active', 'past_due', 'grace']),
        head('subscriptions').eq('status', 'trialing'),
        head('subscriptions').in('status', ['past_due', 'grace']),
        head('subscription_change_requests').eq('status', 'pending'),
        head('subscriptions').eq('source', 'fixture'),
        head('entitlement_overrides').is('revoked_at', null),
      ]);

    for (const res of [inflight, trialing, pastDue, pendingRequests, fixtureSubs, overrides]) {
      if (res.error) console.error('[admin/summary] count failed', res.error.message);
    }

    return NextResponse.json({
      inflightSubscriptions: inflight.count ?? 0,
      trialing: trialing.count ?? 0,
      pastDue: pastDue.count ?? 0,
      pendingChangeRequests: pendingRequests.count ?? 0,
      fixtureSubscriptions: fixtureSubs.count ?? 0,
      activeOverrides: overrides.count ?? 0,
    });
  } catch (err) {
    const { status, body } = adminErrorResponse(err);
    return NextResponse.json(body, { status });
  }
}
