// ============================================================
// POST /api/broadcasts/drafts — save a broadcast as a draft.
// Server-side (browser INSERT into `broadcasts` is denied at the
// database by migration 064). Drafts never consume entitlement
// units — they are not campaigns and send nothing.
//
//   body: {
//     name,                        // required (a name-less draft is useless)
//     template_name,               // required
//     template_language?,          // default en_US
//     template_variables?,         // object, display metadata
//     audience_filter?,            // object, display metadata
//   }
//   201 → { data: { id } }
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { serviceDb } from '@/lib/saas/db';

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Request body must be a JSON object' },
        { status: 400 },
      );
    }

    const name = cleanString(body.name, 300);
    if (!name) {
      return NextResponse.json({ error: "'name' is required" }, { status: 400 });
    }
    const templateName = cleanString(body.template_name, 512);
    if (!templateName) {
      return NextResponse.json(
        { error: "'template_name' is required" },
        { status: 400 },
      );
    }

    const row: Record<string, unknown> = {
      user_id: ctx.userId,
      account_id: ctx.accountId,
      name,
      template_name: templateName,
      template_language: cleanString(body.template_language, 20) ?? 'en_US',
      status: 'draft',
      total_recipients: 0,
      sent_count: 0,
      delivered_count: 0,
      read_count: 0,
      replied_count: 0,
      failed_count: 0,
    };
    if (body.template_variables && typeof body.template_variables === 'object') {
      row.template_variables = body.template_variables;
    }
    if (body.audience_filter && typeof body.audience_filter === 'object') {
      row.audience_filter = body.audience_filter;
    }

    const { data, error } = await serviceDb()
      .from('broadcasts')
      .insert(row)
      .select('id')
      .single();
    if (error || !data) {
      console.error('[broadcasts/drafts] insert failed', error);
      return NextResponse.json(
        { error: 'Failed to save draft' },
        { status: 500 },
      );
    }

    return NextResponse.json({ data: { id: data.id } }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
