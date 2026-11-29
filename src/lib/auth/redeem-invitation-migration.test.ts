import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrationsDir = join(process.cwd(), "supabase", "migrations");

const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(join(migrationsDir, name), "utf8") }));

function latestFunctionBody(functionName: string): string {
  const header = new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${functionName}\\s*\\(`, "i");
  const latest = migrations.filter(({ sql }) => header.test(sql)).at(-1);
  if (!latest) throw new Error(`${functionName} is not defined in any migration`);
  const start = latest.sql.search(header);
  const bodyStart = latest.sql.indexOf("$$", start);
  const bodyEnd = latest.sql.indexOf("$$", bodyStart + 2);
  return latest.sql.slice(bodyStart + 2, bodyEnd);
}

describe("redeem_invitation migration", () => {
  const body = latestFunctionBody("redeem_invitation");

  // Phase 01 (061) made redemption additive: accepting an invitation
  // creates/reactivates a membership row instead of MOVING the caller
  // out of their existing organization (and deleting it). The old
  // single-account design needed its account to be completely empty
  // and member-free before it would let the caller join; the new
  // design never touches the caller's other organizations at all, so
  // those guards are obsolete — what must be asserted instead is the
  // absence of any destructive path plus the additive write itself.

  it("never deletes or moves the caller's existing account", () => {
    expect(body).not.toMatch(/delete\s+from\s+accounts\s+where/i);
    expect(body).not.toMatch(/v_old_account_id/i);
  });

  it("only adjusts the legacy profiles mirror when it is unset", () => {
    // The guard `account_id is null` keeps a mirror that already
    // points at the caller's current org untouched — redemption
    // must not silently re-point an existing multi-org user.
    expect(body).toMatch(/account_id\s+is\s+null/i);
  });

  it("upserts an active membership for the inviting organization", () => {
    expect(body).toMatch(/insert\s+into\s+public\.account_memberships/i);
    expect(body).toMatch(/on\s+conflict\s*\(account_id,\s*user_id\)/i);
    expect(body).toMatch(/status\s*=\s*'active'/i);
  });

  it("refuses when the caller is already an active member", () => {
    expect(body).toMatch(/already a member/i);
  });
});

describe("member RPC migrations", () => {
  it.each(["set_member_role", "remove_account_member", "transfer_account_ownership"])(
    "%s locks the caller and target profiles in user_id order",
    (functionName) => {
      expect(latestFunctionBody(functionName)).toMatch(
        /from\s+profiles\s+where\s+user_id\s+in\s*\(\s*auth\.uid\(\),\s*p_\w+\s*\)\s+order\s+by\s+user_id\s+for\s+update/i,
      );
    },
  );
});
