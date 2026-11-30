// ============================================================
// POST /api/contacts/import — bulk CSV contact import.
// Server-side, entitlement-guarded (contacts.max, one decision
// for the whole file).
//
//   body: {
//     rows: [{ phone, name?, email?, company?, tagNames?[] }],  // 1..5000
//     canCreateTags?: boolean,   // admin+ may auto-create missing tags
//   }
//   200 → { data: BulkCreateResult }
//   403 → entitlement_exceeded (would exceed contacts.max / unresolvable)
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import {
  createContactsBulkForAccount,
  ContactCapacityError,
  type BulkCreateRow,
} from '@/lib/contacts/server-create';
import { serviceDb } from '@/lib/saas/db';

const MAX_ROWS = 5000;

function clean(value: unknown, max: number): string | null {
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

    const rawRows = Array.isArray(body.rows) ? body.rows : [];
    if (rawRows.length === 0) {
      return NextResponse.json({ error: "'rows' must be a non-empty array" }, { status: 400 });
    }
    if (rawRows.length > MAX_ROWS) {
      return NextResponse.json(
        { error: `An import is capped at ${MAX_ROWS} rows per request` },
        { status: 400 },
      );
    }

    const rows: BulkCreateRow[] = [];
    for (const raw of rawRows) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const phone = clean(r.phone, 40);
      if (!phone) continue;
      const tagNames = Array.isArray(r.tagNames)
        ? r.tagNames
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim().slice(0, 80))
            .filter(Boolean)
            .slice(0, 20)
        : undefined;
      rows.push({
        phone,
        name: clean(r.name, 200),
        email: clean(r.email, 320),
        company: clean(r.company, 200),
        tagNames,
      });
    }
    if (rows.length === 0) {
      return NextResponse.json(
        { error: 'No usable rows (each row needs a phone)' },
        { status: 400 },
      );
    }

    // Tag auto-creation is an admin+ privilege — honor the same
    // semantics as the pre-Phase-03 client import.
    const canCreateTags =
      body.canCreateTags === true && hasMinRole(ctx.role, 'admin');

    const result = await createContactsBulkForAccount(
      rows,
      ctx.accountId,
      ctx.userId,
      { canCreateTags },
      serviceDb(),
    );

    return NextResponse.json({ data: result });
  } catch (err) {
    if (err instanceof ContactCapacityError) return err.response;
    return toErrorResponse(err);
  }
}
