import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';

const mocks = vi.hoisted(() => ({
  guardCapacity: vi.fn(),
}));

vi.mock('@/lib/saas/enforce', () => ({
  guardCapacity: mocks.guardCapacity,
}));

import {
  createContactForAccount,
  createContactsBulkForAccount,
  ContactCapacityError,
} from './server-create';

const allow = { allowed: true as const };
const deny = () => ({
  allowed: false as const,
  response: NextResponse.json(
    { error: 'Plan limit reached', code: 'entitlement_exceeded', limit: 3, current: 3 },
    { status: 403 },
  ),
});

/** Minimal fake of the supabase query surface this module uses. */
function makeDb({ existingKeys = [] as string[], count = 0 } = {}) {
  const state = { inserts: [] as unknown[] };
  const db = {
    from(table: string) {
      if (table !== 'contacts') throw new Error(`unexpected table ${table}`);
      return {
        select(cols: string, opts?: { count?: string; head?: boolean }) {
          if (opts?.head) {
            return { eq: async () => ({ count, error: null }) };
          }
          return {
            eq: () => ({
              in: async (_col: string, keys: string[]) => ({
                data: keys
                  .filter((k) => existingKeys.includes(k))
                  .map((k) => ({ phone_normalized: k })),
                error: null,
              }),
            }),
          };
        },
        insert(rows: Record<string, unknown> | Record<string, unknown>[]) {
          state.inserts.push(rows);
          const arr = Array.isArray(rows) ? rows : [rows];
          return {
            select: (cols2?: string) => {
              if (cols2 === 'id') {
                return {
                  single: async () => ({
                    data: { id: `id-${arr[0].phone}` },
                    error: null,
                  }),
                };
              }
              // select('id, phone') is awaited directly
              return Promise.resolve({
                data: arr.map((r) => ({ id: `id-${r.phone}`, phone: r.phone })),
                error: null,
              });
            },
          };
        },
      };
    },
  };
  return { db: db as never, state };
}

beforeEach(() => {
  mocks.guardCapacity.mockReset();
  mocks.guardCapacity.mockResolvedValue(allow);
});

describe('createContactForAccount', () => {
  it('returns the existing contact without touching the guard', async () => {
    const { db } = makeDb({ existingKeys: ['2348011112222'], count: 10 });
    // findExistingContact queries .in(phoneVariants) — emulate a direct hit
    // by using a bare db double instead:
    const hit = {
      from: () => ({
        select: () => ({
          eq: () => ({
            in: async () => ({
              data: [{ id: 'existing-1', phone: '+2348011112222' }],
              error: null,
            }),
          }),
        }),
      }),
    } as never;
    const res = await createContactForAccount(hit, 'a-1', 'u-1', { phone: '+2348011112222' });
    expect(res).toEqual({ id: 'existing-1', created: false });
    expect(mocks.guardCapacity).not.toHaveBeenCalled();
    void db;
  });

  it('creates the contact when capacity allows', async () => {
    const { db, state } = makeDb({ count: 2 });
    const res = await createContactForAccount(db, 'a-1', 'u-1', {
      phone: '+2348011112222',
      name: 'New Person',
    });
    expect(res.created).toBe(true);
    expect(mocks.guardCapacity).toHaveBeenCalledWith('a-1', 'contacts.max', 2, 1);
    expect(state.inserts).toHaveLength(1);
  });

  it('throws ContactCapacityError and inserts nothing when the plan is full', async () => {
    mocks.guardCapacity.mockResolvedValue(deny());
    const { db, state } = makeDb({ count: 3 });
    await expect(
      createContactForAccount(db, 'a-1', 'u-1', { phone: '+2348011112222' }),
    ).rejects.toBeInstanceOf(ContactCapacityError);
    expect(state.inserts).toHaveLength(0);
  });
});

describe('createContactsBulkForAccount', () => {
  it('makes ONE capacity decision for the whole batch', async () => {
    const { db, state } = makeDb({ existingKeys: [], count: 1 });
    const rows = [
      { phone: '+14155550100' },
      { phone: '+14155550101' },
      { phone: '+14155550100' }, // in-file duplicate
      { phone: 'not-a-phone' },  // invalid
    ];
    const result = await createContactsBulkForAccount(rows, 'a-1', 'u-1', { canCreateTags: false }, db);

    expect(mocks.guardCapacity).toHaveBeenCalledTimes(1);
    expect(mocks.guardCapacity).toHaveBeenCalledWith('a-1', 'contacts.max', 1, 2);
    expect(result.imported).toBe(2);
    expect(result.duplicatesInFile).toBe(1);
    expect(result.invalidPhone).toBe(1);
    expect(result.failed).toBe(0);
    expect(state.inserts).toHaveLength(1); // single chunk insert
    expect((state.inserts[0] as unknown[]).length).toBe(2);
  });

  it('skips contacts already in the account and only gates the delta', async () => {
    // normalizeKey('+14155550100') === '14155550100'
    const { db } = makeDb({ existingKeys: ['14155550100'], count: 10 });
    const result = await createContactsBulkForAccount(
      [{ phone: '+14155550100' }, { phone: '+14155550102' }],
      'a-1',
      'u-1',
      { canCreateTags: false },
      db,
    );
    expect(result.skipped).toBe(1);
    expect(result.imported).toBe(1);
    expect(mocks.guardCapacity).toHaveBeenCalledWith('a-1', 'contacts.max', 10, 1);
  });

  it('writes NOTHING and throws when the batch would exceed capacity', async () => {
    mocks.guardCapacity.mockResolvedValue(deny());
    const { db, state } = makeDb({ existingKeys: [], count: 3 });
    await expect(
      createContactsBulkForAccount(
        [{ phone: '+14155550100' }, { phone: '+14155550101' }],
        'a-1',
        'u-1',
        { canCreateTags: false },
        db,
      ),
    ).rejects.toBeInstanceOf(ContactCapacityError);
    expect(state.inserts).toHaveLength(0);
  });

  it('does not call the guard when every row is a duplicate/existing', async () => {
    const { db } = makeDb({ existingKeys: ['14155550100'], count: 99 });
    const result = await createContactsBulkForAccount(
      [{ phone: '+14155550100' }],
      'a-1',
      'u-1',
      { canCreateTags: false },
      db,
    );
    expect(result.imported).toBe(0);
    expect(mocks.guardCapacity).not.toHaveBeenCalled();
  });
});
