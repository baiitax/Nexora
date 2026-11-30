// ============================================================
// /api/saas/summary — org commercial summary for the Billing tab.
// Admin+ only (commercial data). Reads run through the caller's
// RLS-scoped client, so an org can never see another's data.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { createClient } from '@/lib/supabase/server';
import { getOrgCommercialSummary } from '@/lib/saas/org-summary';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const supabase = await createClient();
    const summary = await getOrgCommercialSummary(supabase, ctx.accountId);
    return NextResponse.json({ summary });
  } catch (err) {
    return toErrorResponse(err);
  }
}
