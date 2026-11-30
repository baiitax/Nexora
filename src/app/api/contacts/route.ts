// ============================================================
// POST /api/contacts — create (or match) a contact from the
// dashboard. Server-side, entitlement-guarded (contacts.max).
//
//   body: { phone, name?, email?, company? }
//   201 → { data: { id, created: true } }
//   200 → { data: { id, created: false } }  (phone already existed)
//   403 → entitlement_exceeded (contacts.max reached / unresolvable)
//
// Browser-side INSERT into `contacts` is denied at the database
// (migration 064); this route is the only dashboard path in.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  createContactForAccount,
  ContactCapacityError,
} from '@/lib/contacts/server-create';
import { serviceDb } from '@/lib/saas/db';

const MAX_LEN = { phone: 40, name: 200, email: 320, company: 200 } as const;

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

    const phone = clean(body.phone, MAX_LEN.phone);
    if (!phone) {
      return NextResponse.json({ error: "'phone' is required" }, { status: 400 });
    }

    const { id, created } = await createContactForAccount(
      serviceDb(),
      ctx.accountId,
      ctx.userId,
      {
        phone,
        name: clean(body.name, MAX_LEN.name),
        email: clean(body.email, MAX_LEN.email),
        company: clean(body.company, MAX_LEN.company),
      },
    );

    return NextResponse.json(
      { data: { id, created } },
      { status: created ? 201 : 200 },
    );
  } catch (err) {
    if (err instanceof ContactCapacityError) return err.response;
    return toErrorResponse(err);
  }
}
