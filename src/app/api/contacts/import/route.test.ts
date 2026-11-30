import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  createContactsBulkForAccount: vi.fn(),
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
  return {
    ...mod,
    createContactsBulkForAccount: mocks.createContactsBulkForAccount,
  };
});

import { ContactCapacityError } from '@/lib/contacts/server-create';
import { POST } from './route';

const ctx = (role: 'agent' | 'admin') => ({
  supabase: {},
  accountId: 'account-1',
  userId: 'user-1',
  role,
  account: { id: 'account-1', name: 'Acme' },
});

function request(body: unknown) {
  return new Request('https://x.test/api/contacts/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const okResult = {
  imported: 2,
  skipped: 1,
  duplicatesInFile: 1,
  invalidPhone: 0,
  failed: 0,
  failedDetails: [],
  tagsAssigned: 0,
  skippedTagNames: [],
};

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.createContactsBulkForAccount.mockReset();
  mocks.requireRole.mockResolvedValue(ctx('agent'));
  mocks.createContactsBulkForAccount.mockResolvedValue(okResult);
});

describe('POST /api/contacts/import', () => {
  it('imports rows and returns the server-computed result', async () => {
    const res = await POST(
      request({ rows: [{ phone: '+14155550100' }, { phone: '+14155550101' }] }),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.imported).toBe(2);
    expect(mocks.createContactsBulkForAccount).toHaveBeenCalledWith(
      [
        { phone: '+14155550100', name: null, email: null, company: null, tagNames: undefined },
        { phone: '+14155550101', name: null, email: null, company: null, tagNames: undefined },
      ],
      'account-1',
      'user-1',
      { canCreateTags: false },
      { name: 'service-db' },
    );
  });

  it('forces canCreateTags=false for agent-role callers even if requested', async () => {
    await POST(
      request({ rows: [{ phone: '+14155550100' }], canCreateTags: true }),
    );
    expect(mocks.createContactsBulkForAccount).toHaveBeenCalledWith(
      expect.anything(),
      'account-1',
      'user-1',
      { canCreateTags: false },
      expect.anything(),
    );
  });

  it('honours canCreateTags for admin-role callers', async () => {
    mocks.requireRole.mockResolvedValue(ctx('admin'));
    await POST(
      request({ rows: [{ phone: '+14155550100' }], canCreateTags: true }),
    );
    expect(mocks.createContactsBulkForAccount).toHaveBeenCalledWith(
      expect.anything(),
      'account-1',
      'user-1',
      { canCreateTags: true },
      expect.anything(),
    );
  });

  it('returns 400 for an empty rows array', async () => {
    const res = await POST(request({ rows: [] }));
    expect(res.status).toBe(400);
    expect(mocks.createContactsBulkForAccount).not.toHaveBeenCalled();
  });

  it('returns 400 when no row carries a phone', async () => {
    const res = await POST(request({ rows: [{ name: 'no phone' }] }));
    expect(res.status).toBe(400);
    expect(mocks.createContactsBulkForAccount).not.toHaveBeenCalled();
  });

  it('returns 403 and writes nothing when the capacity gate denies', async () => {
    const denied = NextResponse.json(
      { error: 'Plan limit reached', code: 'entitlement_exceeded', limit: 25, current: 25 },
      { status: 403 },
    );
    mocks.createContactsBulkForAccount.mockRejectedValue(
      new ContactCapacityError(denied),
    );

    const res = await POST(request({ rows: [{ phone: '+14155550100' }] }));

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('entitlement_exceeded');
  });

  it('returns 401 when there is no session', async () => {
    mocks.requireRole.mockRejectedValue(
      Object.assign(new Error('no session'), { status: 401 }),
    );
    const res = await POST(request({ rows: [{ phone: '+14155550100' }] }));
    expect(res.status).toBe(401);
  });
});
