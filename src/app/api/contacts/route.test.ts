import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  createContactForAccount: vi.fn(),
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
  serviceDb: () => ({ name: 'service-db' }),
}));

vi.mock('@/lib/contacts/server-create', async (importOriginal) => {
  const mod =
    await importOriginal<typeof import('@/lib/contacts/server-create')>();
  return { ...mod, createContactForAccount: mocks.createContactForAccount };
});

import { ContactCapacityError } from '@/lib/contacts/server-create';
import { POST } from './route';

const ctx = {
  supabase: {},
  accountId: 'account-1',
  userId: 'user-1',
  role: 'agent' as const,
  account: { id: 'account-1', name: 'Acme' },
};

function request(body: unknown) {
  return new Request('https://x.test/api/contacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.createContactForAccount.mockReset();
  mocks.requireRole.mockResolvedValue(ctx);
});

describe('POST /api/contacts', () => {
  it('creates a contact and returns 201 with the id', async () => {
    mocks.createContactForAccount.mockResolvedValue({ id: 'c-1', created: true });

    const res = await POST(request({ phone: '+2348012345678', name: '  Ada  ' }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({ id: 'c-1', created: true });
    expect(mocks.createContactForAccount).toHaveBeenCalledWith(
      { name: 'service-db' },
      'account-1',
      'user-1',
      {
        phone: '+2348012345678',
        name: 'Ada',
        email: null,
        company: null,
      },
    );
  });

  it('returns 200 when the phone already exists (nothing inserted)', async () => {
    mocks.createContactForAccount.mockResolvedValue({ id: 'c-9', created: false });

    const res = await POST(request({ phone: '+2348012345678' }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.created).toBe(false);
  });

  it('returns 403 with the capacity decision when the plan is full', async () => {
    const denied = NextResponse.json(
      { error: 'Plan limit reached', code: 'entitlement_exceeded', limit: 25 },
      { status: 403 },
    );
    mocks.createContactForAccount.mockRejectedValue(
      new ContactCapacityError(denied),
    );

    const res = await POST(request({ phone: '+2348012345678' }));

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('entitlement_exceeded');
  });

  it('returns 400 when phone is missing', async () => {
    const res = await POST(request({ name: 'No Phone' }));
    expect(res.status).toBe(400);
    expect(mocks.createContactForAccount).not.toHaveBeenCalled();
  });

  it('returns 401 when there is no session', async () => {
    mocks.requireRole.mockRejectedValue(
      Object.assign(new Error('no session'), { status: 401 }),
    );
    const res = await POST(request({ phone: '+2348012345678' }));
    expect(res.status).toBe(401);
    expect(mocks.createContactForAccount).not.toHaveBeenCalled();
  });
});
