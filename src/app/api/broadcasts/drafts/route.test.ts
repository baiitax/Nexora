import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  insertSingle: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (err: { status?: number; message?: string }) =>
    NextResponse.json(
      { error: err?.message ?? 'internal' },
      { status: err?.status ?? 500 },
    ),
}));

vi.mock('@/lib/saas/db', () => ({
  serviceDb: () => ({
    from: () => ({
      insert: () => ({
        select: () => ({ single: mocks.insertSingle }),
      }),
    }),
  }),
}));

vi.mock('@/lib/saas/enforce', () => ({
  guardMonthly: vi.fn(),
  meterUsage: vi.fn(),
}));

import { POST } from './route';

const ctx = {
  supabase: {},
  accountId: 'account-1',
  userId: 'user-1',
  role: 'agent' as const,
  account: { id: 'account-1', name: 'Acme' },
};

function request(body: unknown) {
  return new Request('https://x.test/api/broadcasts/drafts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.insertSingle.mockReset();
  mocks.requireRole.mockResolvedValue(ctx);
  mocks.insertSingle.mockResolvedValue({ data: { id: 'draft-1' }, error: null });
});

describe('POST /api/broadcasts/drafts', () => {
  it('saves a draft and returns 201 with its id', async () => {
    const res = await POST(
      request({ name: 'October promo', template_name: 'promo_oct' }),
    );

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.id).toBe('draft-1');
  });

  it('400s when name is missing', async () => {
    const res = await POST(request({ template_name: 'promo_oct' }));
    expect(res.status).toBe(400);
    expect(mocks.insertSingle).not.toHaveBeenCalled();
  });

  it('400s when template_name is missing', async () => {
    const res = await POST(request({ name: 'draft' }));
    expect(res.status).toBe(400);
    expect(mocks.insertSingle).not.toHaveBeenCalled();
  });

  it('returns 401 when there is no session', async () => {
    mocks.requireRole.mockRejectedValue(
      Object.assign(new Error('no session'), { status: 401 }),
    );
    const res = await POST(request({ name: 'd', template_name: 't' }));
    expect(res.status).toBe(401);
  });
});
