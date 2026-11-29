import { afterEach, describe, expect, it, vi } from "vitest";

// getCurrentAccount resolves the caller's account context. The
// regression this file guards (issue #294): account loading must NOT
// depend on a PostgREST embedded FK join (`accounts!inner`), because a
// stale schema cache makes that embed fail hard and blanks the whole
// context. It must instead read the profile and then the account with
// two plain point queries.

// ------------------------------------------------------------
// Chainable Supabase query-builder mock. Each `.from(table)` hands back
// a thenable builder pre-loaded with the result queued for that table,
// so we can assert which tables were queried and with what filters.
// ------------------------------------------------------------
interface BuilderCall {
  table: string;
  columns?: string;
  eqArgs: [string, unknown][];
  inArgs?: [string, unknown[]];
}

// The cookie store mock — tests can set `activeAccountCookie` to
// simulate a browser holding an `nx_active_account` selection.
let activeAccountCookie: string | null = null;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "nx_active_account" && activeAccountCookie
        ? { value: activeAccountCookie }
        : undefined,
  }),
}));

function makeClient(opts: {
  user: { id: string } | null;
  userErr?: unknown;
  byTable: Record<string, { data: unknown; error: unknown }>;
}) {
  const calls: BuilderCall[] = [];

  const from = (table: string) => {
    const call: BuilderCall = { table, eqArgs: [] };
    calls.push(call);
    const result = () => opts.byTable[table] ?? { data: null, error: null };
    const builder = {
      select(columns: string) {
        call.columns = columns;
        return builder;
      },
      eq(col: string, val: unknown) {
        call.eqArgs.push([col, val]);
        return builder;
      },
      in(col: string, vals: unknown[]) {
        call.inArgs = [col, vals];
        return builder;
      },
      order() {
        // PostgREST resolves here; the membership query awaits the chain.
        return Promise.resolve(result());
      },
      maybeSingle() {
        return Promise.resolve(result());
      },
      // PostgREST builders are thenable — awaiting one resolves the
      // accumulated query (used by the membership → accounts lookup).
      then(
        onFulfilled?: (value: { data: unknown; error: unknown }) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) {
        return Promise.resolve(result()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    calls,
    client: {
      auth: {
        getUser: () =>
          Promise.resolve({
            data: { user: opts.user },
            error: opts.userErr ?? null,
          }),
      },
      from,
    },
  };
}

const createClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => createClient(),
}));

const { getCurrentAccount, UnauthorizedError, ForbiddenError } = await import(
  "./account"
);

afterEach(() => {
  vi.clearAllMocks();
  activeAccountCookie = null;
});

describe("getCurrentAccount", () => {
  it("resolves context via a plain accounts lookup, not an embedded join", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "owner" },
          error: null,
        },
        accounts: { data: { id: "acct-1", name: "Acme" }, error: null },
      },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    expect(ctx).toMatchObject({
      userId: "user-1",
      accountId: "acct-1",
      role: "owner",
      account: { id: "acct-1", name: "Acme" },
    });

    // Membership lookup first (empty in this fixture → legacy
    // fallback), then profiles by user_id, then accounts by id.
    // Neither selects an embedded relationship — the regression guard.
    expect(calls.map((c) => c.table)).toEqual([
      "account_memberships",
      "profiles",
      "accounts",
    ]);
    const profileCall = calls.find((c) => c.table === "profiles")!;
    const accountsCall = calls.find((c) => c.table === "accounts")!;
    expect(profileCall.columns).not.toMatch(/accounts!/);
    expect(profileCall.eqArgs).toEqual([["user_id", "user-1"]]);
    expect(accountsCall.columns).not.toMatch(/accounts!/);
    expect(accountsCall.eqArgs).toEqual([["id", "acct-1"]]);
  });

  it("throws UnauthorizedError when there is no session", async () => {
    const { client } = makeClient({ user: null, byTable: {} });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("maps a profiles query error to 'Could not load account context'", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Could not load account context",
    );
  });

  it("maps an accounts query error to 'Could not load account context'", async () => {
    // The exact #294 shape if the embed were still in play, but now on
    // the decoupled accounts lookup: profile resolves, account read errors.
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "admin" },
          error: null,
        },
        accounts: { data: null, error: { code: "PGRST200" } },
      },
    });
    createClient.mockReturnValue(client);
    const err = await getCurrentAccount().catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toBe("Could not load account context");
  });

  it("rejects a profile not linked to an account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: { data: { account_id: null, account_role: null }, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });

  it("rejects an account_id that resolves to no readable account", async () => {
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: {
        profiles: {
          data: { account_id: "acct-1", account_role: "viewer" },
          error: null,
        },
        accounts: { data: null, error: null },
      },
    });
    createClient.mockReturnValue(client);
    await expect(getCurrentAccount()).rejects.toThrow(
      "Profile is not linked to an account",
    );
  });

  // ---- NEXORA Phase 01: membership-aware resolution -----------

  const twoMemberships = {
    account_memberships: {
      data: [
        { account_id: "acct-1", role: "owner", created_at: "2025-01-01T00:00:00Z" },
        { account_id: "acct-2", role: "agent", created_at: "2026-02-01T00:00:00Z" },
      ],
      error: null,
    },
    accounts: {
      data: [
        { id: "acct-1", name: "Personal" },
        { id: "acct-2", name: "Workspace" },
      ],
      error: null,
    },
  };

  it("resolves the oldest active membership by default, without touching profiles", async () => {
    const { client, calls } = makeClient({
      user: { id: "user-1" },
      byTable: { ...twoMemberships },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    expect(ctx.accountId).toBe("acct-1");
    expect(ctx.role).toBe("owner");
    expect(ctx.account).toEqual({ id: "acct-1", name: "Personal" });
    expect(ctx.memberships?.map((m) => m.accountId)).toEqual([
      "acct-1",
      "acct-2",
    ]);
    // Memberships + point account lookup; profiles NOT consulted.
    expect(calls.map((c) => c.table)).toEqual([
      "account_memberships",
      "accounts",
    ]);
  });

  it("honours the nx_active_account cookie when it names an active membership", async () => {
    activeAccountCookie = "acct-2";
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: { ...twoMemberships },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    expect(ctx.accountId).toBe("acct-2");
    expect(ctx.role).toBe("agent");
  });

  it("ignores a cookie hint that names an org the user is not a member of", async () => {
    activeAccountCookie = "acct-not-mine";
    const { client } = makeClient({
      user: { id: "user-1" },
      byTable: { ...twoMemberships },
    });
    createClient.mockReturnValue(client);

    const ctx = await getCurrentAccount();

    // Falls back to the oldest membership — the cookie grants nothing.
    expect(ctx.accountId).toBe("acct-1");
  });
});
