import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  guardMonthly: vi.fn(),
  meterUsage: vi.fn(),
  createBroadcast: vi.fn(),
  deliverBroadcast: vi.fn(),
  afterFns: [] as (() => Promise<void>)[],
}));

vi.mock('next/server', async (importOriginal) => {
  const mod = await importOriginal<typeof import('next/server')>();
  return {
    ...mod,
    after: (fn: () => Promise<void>) => {
      mocks.afterFns.push(fn);
    },
  };
});

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({ supabase: {}, accountId: 'account-1' })),
}));

vi.mock('@/lib/api/v1/contacts', () => ({
  resolveAuditUserId: vi.fn(async () => 'owner-1'),
  ContactError: class ContactError extends Error {
    status: number;
    constructor(message: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock('@/lib/whatsapp/broadcast-core', () => ({
  createBroadcast: mocks.createBroadcast,
  deliverBroadcast: mocks.deliverBroadcast,
  BroadcastError: class BroadcastError extends Error {
    code: string;
    status: number;
    constructor(code: string, message: string, status: number) {
      super(message);
      this.code = code;
      this.status = status;
    }
  },
}));

vi.mock('@/lib/saas/enforce', () => ({
  guardMonthly: mocks.guardMonthly,
  meterUsage: mocks.meterUsage,
}));

import { POST } from './route';

const allow = { allowed: true as const };
const plan = {
  broadcastId: 'b-1',
  templateName: 'promo_oct',
  templateLanguage: 'en_US',
  phoneNumberId: 'pn-1',
  accessToken: 'token',
  templateRow: null,
  planned: [{ recipientRowId: 'r-1', phone: '+14155550100', params: [] }],
  rejected: 0,
  duplicates: 0,
};

function request(body: unknown) {
  return new Request('https://x.test/api/v1/broadcasts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer nxn_test' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.guardMonthly.mockReset();
  mocks.meterUsage.mockReset();
  mocks.createBroadcast.mockReset();
  mocks.deliverBroadcast.mockReset();
  mocks.afterFns.length = 0;
  mocks.guardMonthly.mockResolvedValue(allow);
  mocks.createBroadcast.mockResolvedValue(plan);
  mocks.deliverBroadcast.mockResolvedValue(1);
});

describe('POST /api/v1/broadcasts — campaign-level metering', () => {
  const body = {
    template_name: 'promo_oct',
    recipients: [{ to: '+14155550100' }],
  };

  it('meters broadcasts.monthly exactly once at creation with a stable idempotency key', async () => {
    const res = await POST(request(body));

    expect(res.status).toBe(202);
    const campaignMeters = mocks.meterUsage.mock.calls.filter(
      (c) => c[1] === 'broadcasts.monthly',
    );
    expect(campaignMeters).toEqual([
      ['account-1', 'broadcasts.monthly', 1, 'broadcast', 'v1-broadcast-campaign:b-1'],
    ]);
  });

  it('meters messages.outbound.monthly by the delivered count in after()', async () => {
    mocks.deliverBroadcast.mockResolvedValue(3);

    const res = await POST(request(body));
    expect(res.status).toBe(202);
    expect(mocks.afterFns).toHaveLength(1);

    await mocks.afterFns[0]();

    const messageMeters = mocks.meterUsage.mock.calls.filter(
      (c) => c[1] === 'messages.outbound.monthly',
    );
    expect(messageMeters).toEqual([
      ['account-1', 'messages.outbound.monthly', 3, 'broadcast', 'v1-broadcast-messages:b-1'],
    ]);
  });

  it('refuses the campaign when broadcasts.monthly is exhausted and meters nothing', async () => {
    mocks.guardMonthly.mockImplementation(async (_a: string, key: string) =>
      key === 'broadcasts.monthly'
        ? {
            allowed: false,
            response: new Response(
              JSON.stringify({ error: 'limit', code: 'entitlement_exceeded' }),
              { status: 403 },
            ),
          }
        : allow,
    );

    const res = await POST(request(body));

    expect(res.status).toBe(403);
    expect(mocks.createBroadcast).not.toHaveBeenCalled();
    expect(mocks.meterUsage).not.toHaveBeenCalled();
  });
});
