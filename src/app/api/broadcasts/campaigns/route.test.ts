import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  guardMonthly: vi.fn(),
  meterUsage: vi.fn(),
  rpc: vi.fn(),
  updateEq: vi.fn(),
  ownedIn: vi.fn(),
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
    from: (table: string) => {
      if (table === 'contacts') {
        return {
          select: () => ({
            eq: () => ({ in: mocks.ownedIn }),
          }),
        };
      }
      if (table === 'broadcasts') {
        return {
          update: () => ({ eq: mocks.updateEq }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
    rpc: mocks.rpc,
  }),
}));

vi.mock('@/lib/saas/enforce', () => ({
  guardMonthly: mocks.guardMonthly,
  meterUsage: mocks.meterUsage,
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
  return new Request('https://x.test/api/broadcasts/campaigns', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const allow = { allowed: true as const };
const deny403 = () => ({
  allowed: false as const,
  response: NextResponse.json(
    { error: 'Plan limit reached', code: 'entitlement_exceeded', entitlement: 'x' },
    { status: 403 },
  ),
});

const validBody = {
  name: 'October promo',
  template_name: 'promo_oct',
  recipients: [
    { contact_id: '11111111-1111-1111-1111-111111111111', template_params: ['Ada'] },
    { contact_id: '22222222-2222-2222-2222-222222222222', template_params: ['Bola'] },
  ],
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireRole.mockResolvedValue(ctx);
  mocks.guardMonthly.mockResolvedValue(allow);
  mocks.ownedIn.mockImplementation(async (_col: string, ids: string[]) => ({
    data: ids.map((id) => ({ id })),
    error: null,
  }));
  mocks.rpc.mockResolvedValue({
    data: [
      { broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: '11111111-1111-1111-1111-111111111111' },
      { broadcast_id: 'b-1', recipient_id: 'r-2', contact_id: '22222222-2222-2222-2222-222222222222' },
    ],
    error: null,
  });
  mocks.updateEq.mockResolvedValue({ error: null });
});

describe('POST /api/broadcasts/campaigns', () => {
  it('creates the campaign atomically, meters broadcasts.monthly once, returns 201', async () => {
    const res = await POST(request(validBody));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({
      broadcast_id: 'b-1',
      status: 'sending',
      total_recipients: 2,
    });

    // Campaign unit + per-recipient message allowance both checked.
    expect(mocks.guardMonthly).toHaveBeenCalledWith('account-1', 'broadcasts.monthly', 1, 'broadcast');
    expect(mocks.guardMonthly).toHaveBeenCalledWith('account-1', 'messages.outbound.monthly', 2, 'broadcast');

    expect(mocks.rpc).toHaveBeenCalledWith(
      'create_broadcast_with_recipients',
      expect.objectContaining({
        p_account_id: 'account-1',
        p_user_id: 'user-1',
        p_total_recipients: 2,
        p_contact_ids: [
          '11111111-1111-1111-1111-111111111111',
          '22222222-2222-2222-2222-222222222222',
        ],
        p_template_params: [['Ada'], ['Bola']],
      }),
    );

    // Campaign-level metering fired exactly once with a stable idempotency key.
    expect(mocks.meterUsage).toHaveBeenCalledTimes(1);
    expect(mocks.meterUsage).toHaveBeenCalledWith(
      'account-1',
      'broadcasts.monthly',
      1,
      'broadcast',
      'campaign:b-1',
    );
  });

  it('de-duplicates repeated contact_ids and counts each contact once', async () => {
    const res = await POST(
      request({
        ...validBody,
        recipients: [
          ...validBody.recipients,
          { contact_id: '11111111-1111-1111-1111-111111111111', template_params: ['Ada again'] },
        ],
      }),
    );

    expect(res.status).toBe(201);
    expect(mocks.rpc).toHaveBeenCalledWith(
      'create_broadcast_with_recipients',
      expect.objectContaining({ p_total_recipients: 2 }),
    );
    expect(mocks.guardMonthly).toHaveBeenCalledWith('account-1', 'messages.outbound.monthly', 2, 'broadcast');
  });

  it('403s when broadcasts.monthly is exhausted — nothing is created', async () => {
    mocks.guardMonthly.mockImplementation(async (_a: string, key: string) =>
      key === 'broadcasts.monthly' ? deny403() : allow,
    );

    const res = await POST(request(validBody));

    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.meterUsage).not.toHaveBeenCalled();
  });

  it('403s when messages.outbound.monthly is exhausted — nothing is created', async () => {
    mocks.guardMonthly.mockImplementation(async (_a: string, key: string) =>
      key === 'messages.outbound.monthly' ? deny403() : allow,
    );

    const res = await POST(request(validBody));

    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.meterUsage).not.toHaveBeenCalled();
  });

  it('400s when a recipient contact belongs to another org', async () => {
    mocks.ownedIn.mockResolvedValue({
      data: [{ id: '11111111-1111-1111-1111-111111111111' }], // second id missing
      error: null,
    });

    const res = await POST(request(validBody));

    expect(res.status).toBe(400);
    expect(mocks.guardMonthly).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('400s on missing template_name', async () => {
    const res = await POST(request({ recipients: validBody.recipients }));
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('400s on empty recipients', async () => {
    const res = await POST(request({ ...validBody, recipients: [] }));
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('400s on a non-UUID contact_id', async () => {
    const res = await POST(
      request({ ...validBody, recipients: [{ contact_id: 'not-a-uuid' }] }),
    );
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('500s without metering when the RPC fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } });

    const res = await POST(request(validBody));

    expect(res.status).toBe(500);
    expect(mocks.meterUsage).not.toHaveBeenCalled();
  });
});
