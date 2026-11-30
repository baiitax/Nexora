import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  checkCapacity: vi.fn(),
  checkCapability: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (err: { status?: number; message?: string }) =>
    NextResponse.json(
      { error: err?.message ?? 'internal' },
      { status: err?.status ?? 500 },
    ),
  AuthError: class AuthError extends Error {},
}));

vi.mock('@/lib/saas/db', () => ({
  serviceDb: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => {
          if (table === 'contacts') {
            return Promise.resolve({ count: 7, error: null });
          }
          return {
            eq: () => Promise.resolve({ count: 2, error: null }),
            in: () => Promise.resolve({ count: 1, error: null }),
          };
        },
      }),
    }),
  }),
}));

vi.mock('@/lib/saas/entitlements/limits', () => ({
  checkCapacity: mocks.checkCapacity,
  checkCapability: mocks.checkCapability,
}));

import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { GET } from './route';

const ctx = {
  supabase: {},
  accountId: 'account-1',
  userId: 'user-1',
  role: 'viewer' as const,
  account: { id: 'account-1', name: 'Acme' },
};

function req(url: string) {
  return new Request(`https://x.test/api/saas/check${url}`);
}

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.checkCapacity.mockReset();
  mocks.checkCapability.mockReset();
  __resetRateLimitForTests();
  mocks.requireRole.mockResolvedValue(ctx);
  mocks.checkCapacity.mockResolvedValue({
    allowed: true,
    limit: 100,
    current: 7,
    remaining: 93,
    source: 'plan',
  });
  mocks.checkCapability.mockResolvedValue({ enabled: true, source: 'plan' });
});

describe('GET /api/saas/check', () => {
  it('returns the capacity decision for a limit key', async () => {
    const res = await GET(req('?key=contacts.max&requesting=3'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      allowed: true,
      limit: 100,
      current: 7,
      remaining: 93,
      capacity: true,
    });
    expect(mocks.checkCapacity).toHaveBeenCalledWith(
      expect.anything(),
      'account-1',
      'contacts.max',
      7,
      3,
    );
  });

  it('returns the capability decision for a capability key', async () => {
    const res = await GET(req('?key=ai.enabled'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ allowed: true, enabled: true, capability: true });
  });

  it('rejects an unknown key with 400 without hitting the DB', async () => {
    const res = await GET(req('?key=bogus.key'));
    expect(res.status).toBe(400);
    expect(mocks.checkCapacity).not.toHaveBeenCalled();
    expect(mocks.checkCapability).not.toHaveBeenCalled();
  });

  it('returns 401/403 when the caller is not signed in', async () => {
    mocks.requireRole.mockRejectedValue(
      Object.assign(new Error('nope'), { status: 401 }),
    );
    const res = await GET(req('?key=contacts.max'));
    expect(res.status).toBe(401);
  });

  it('rate-limits the probe to 30 requests per minute per user+account', async () => {
    let lastStatus = 0;
    for (let i = 0; i < 30; i++) {
      const res = await GET(req('?key=contacts.max'));
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(200);
    const res = await GET(req('?key=contacts.max'));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(typeof body.retry_after_seconds).toBe('number');
  });

  it('a different account is not throttled by another account’s bucket', async () => {
    for (let i = 0; i < 30; i++) {
      await GET(req('?key=contacts.max'));
    }
    mocks.requireRole.mockResolvedValue({ ...ctx, accountId: 'account-2' });
    const res = await GET(req('?key=contacts.max'));
    expect(res.status).toBe(200);
  });
});
