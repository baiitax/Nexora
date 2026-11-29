// ============================================================
// NEXORA Phase 01 — migration + tenancy acceptance harness.
// (Copied from the Phase 00/01 verification tooling — see
//  docs/phase-01-implementation.md for the evidence it produced.)
//
// Usage:
//   cd nexora
//   npm install -D embedded-postgres pg   # one-off, not shipped
//   node supabase/ci/verify-phase01.mjs
//
// Applies EVERY migration to a scratch embedded PostgreSQL, then
// exercises the Phase 01 multi-tenant semantics against the real DB:
// signup bootstrap, additive invitation redemption, org switching,
// role RPCs, ownership transfer, member-removal integrity, and
// cross-tenant RLS enforcement (as non-superuser role).
// ============================================================

// ============================================================
// NEXORA Phase 01 — migration + tenancy acceptance harness.
//
// Applies EVERY migration in supabase/migrations to a scratch
// embedded PostgreSQL, then exercises the Phase 01 multi-tenant
// semantics against the real database: signup bootstrap, invitation
// redemption (additive), organization switching validation, role
// management RPCs, ownership transfer, member removal integrity,
// and cross-tenant RLS enforcement.
//
// pgvector is unavailable on vanilla Postgres, so migration 030's
// semantic-search bits are shimmed (real[] instead of vector) or,
// if that fails, 030-family files are recorded as SKIPPED-VECTOR.
// ============================================================

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

// Paths are configurable; defaults assume this script lives at
// supabase/ci/verify-phase01.mjs inside the repository.
const MIGRATIONS_DIR = process.env.PHASE01_MIGRATIONS_DIR ?? new URL("../migrations", import.meta.url).pathname;
const DATA_DIR = process.env.PHASE01_DATA_DIR ?? new URL("./.phase01-pg-data-" + process.pid, import.meta.url).pathname;
const PORT = Number(process.env.PHASE01_PORT ?? 55500 + (process.pid % 400));

const results = [];
const ok = (name, cond, extra = "") => {
  results.push({ name, pass: !!cond, extra });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const ep = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: "postgres",
    password: "postgres",
    port: PORT,
    persistent: false,
  });

  await ep.initialise();
  await ep.start();
  // Wait until the server accepts connections (up to 30s).
  let probe = null;
  for (let attempt = 0; attempt < 60 && !probe; attempt++) {
    try {
      probe = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
      await probe.connect();
      await probe.end();
    } catch {
      probe = null;
      await sleep(500);
    }
  }
  if (!probe) throw new Error("embedded postgres did not become ready");

  const superClient = new pg.Client({
    host: "127.0.0.1",
    port: PORT,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  await superClient.connect();

  // ---------- Scratch stubs for Supabase-owned objects ----------
  await superClient.query(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS storage;

    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text UNIQUE,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('nexora.test_uid', true), '')::uuid
    $$;

    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY,
      name text NOT NULL,
      public boolean DEFAULT false,
      file_size_limit bigint,
      allowed_mime_types text[],
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text,
      owner uuid,
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
    LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array(name, '/') $$;

    -- Supabase-style helper roles the migrations grant to.
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN;
      END IF;
    END $$;

    -- Supabase realtime publication stub.
    CREATE PUBLICATION supabase_realtime;
  `);

  // ---------- Apply migrations in order ----------
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const skippedVector = [];
  const failed = [];
  for (const file of files) {
    let sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    if (file.startsWith("030_")) {
      sql = sql
        .replace(/CREATE EXTENSION IF NOT EXISTS vector;/, "-- shimmed: pgvector unavailable in vanilla Postgres")
        .replace(/embedding\s+vector\(1536\)/, "embedding real[]")
        .replace(/CREATE INDEX[^;]*USING hnsw[^;]*;/s, "-- shimmed: hnsw index dropped")
        .replace(/p_query_embedding::vector\(1536\)/g, "p_query_embedding::real[]");
    }
    try {
      await superClient.query(sql);
    } catch (err) {
      if (/030_ai_knowledge|032_fix_ai_knowledge|053_ai_reply/.test(file)) {
        skippedVector.push({ file, error: err.message });
      } else {
        failed.push({ file, error: err.message });
        console.error(`MIGRATION FAIL ${file}: ${err.message}`);
      }
    }
  }
  for (const s of skippedVector) {
    console.error(`VECTOR-SHIM SKIP ${s.file}: ${s.error}`);
  }
  console.log(`\nMigrations applied: ${files.length - failed.length - skippedVector.length}/${files.length}` +
    (skippedVector.length ? ` (vector-shimmed: ${skippedVector.map(s => s.file).join(", ")})` : ""));
  ok("all migrations apply cleanly (excluding pgvector shim)", failed.length === 0,
     failed.map(f => f.file).join(","));

  // ---------- Emulate Supabase default grants ----------
  await superClient.query(`
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
  `);

  // ============================================================
  // Seed: three users sign up (trigger bootstraps org + profile +
  // membership for each).
  // ============================================================
  const sha256 = (s) => createHash("sha256").update(s).digest("hex");
  const uidOf = async (email) =>
    (await superClient.query("SELECT id FROM auth.users WHERE email = $1", [email])).rows[0]?.id;

  await superClient.query(
    "INSERT INTO auth.users (email, raw_user_meta_data) VALUES ($1, $2), ($3, $4), ($5, $6)",
    ["amina@example.com", JSON.stringify({ full_name: "Amina Yusuf" }),
     "bilal@example.com", JSON.stringify({ full_name: "Bilal Okoye" }),
     "chidi@example.com", JSON.stringify({ full_name: "Chidi Mensah" })],
  );
  const uA = await uidOf("amina@example.com");
  const uB = await uidOf("bilal@example.com");
  const uC = await uidOf("chidi@example.com");

  const orgOf = async (userId) =>
    (await superClient.query(
      "SELECT account_id FROM account_memberships WHERE user_id = $1 AND status = 'active' ORDER BY created_at", [userId],
    )).rows.map(r => r.account_id);

  const [orgA] = await orgOf(uA);
  const [orgB] = await orgOf(uB);
  const [orgC] = await orgOf(uC);

  ok("signup trigger creates account + profile + ACTIVE membership", !!(orgA && orgB && orgC));
  const mirror = await superClient.query(
    "SELECT account_id, account_role FROM profiles WHERE user_id = $1", [uA]);
  ok("profile mirror populated on signup (legacy compat)",
     mirror.rows[0]?.account_id === orgA && mirror.rows[0]?.account_role === "owner");

  // ============================================================
  // Invitation: Amina invites Bilal into Amina's org as agent.
  // Redemption must be ADDITIVE — Bilal keeps his org, his data,
  // his ownership.
  // ============================================================
  const token = "phase01-test-token";
  await superClient.query(
    `INSERT INTO account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
     VALUES ($1, $2, 'agent', $3, now() + interval '1 day')`,
    [orgA, sha256(token), uA],
  );
  await superClient.query("SELECT set_config('nexora.test_uid', $1, false)", [uB]);
  const redeemed = await superClient.query("SELECT public.redeem_invitation($1) AS account_id", [sha256(token)]);
  ok("redeem_invitation returns the inviting organization", redeemed.rows[0].account_id === orgA);

  const bilalMemberships = await superClient.query(
    "SELECT account_id, role, status FROM account_memberships WHERE user_id = $1 ORDER BY created_at", [uB]);
  ok("redemption is additive — Bilal keeps personal org AND joins Amina's",
     bilalMemberships.rows.length === 2 &&
     bilalMemberships.rows.some(r => r.account_id === orgB && r.role === "owner") &&
     bilalMemberships.rows.some(r => r.account_id === orgA && r.role === "agent"));

  const bilalMirror = await superClient.query("SELECT account_id FROM profiles WHERE user_id = $1", [uB]);
  ok("profiles mirror NOT silently repointed on redeem", bilalMirror.rows[0].account_id === orgB);

  // Invitation replay must be rejected.
  let replayError = null;
  try {
    await superClient.query("SELECT public.redeem_invitation($1)", [sha256(token)]);
  } catch (err) { replayError = err.message; }
  ok("invitation replay is rejected", !!replayError && /already been redeemed/i.test(replayError));

  // Bilal already-member guard (redeem a *different*, valid token).
  const token2 = "phase01-test-token-2";
  await superClient.query(
    `INSERT INTO account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
     VALUES ($1, $2, 'viewer', $3, now() + interval '1 day')`,
    [orgA, sha256(token2), uA]);
  await superClient.query("SELECT set_config('nexora.test_uid', $1, false)", [uB]);
  let alreadyMember = null;
  try {
    await superClient.query("SELECT public.redeem_invitation($1)", [sha256(token2)]);
  } catch (err) { alreadyMember = err.message; }
  ok("redeeming a second invite for an org you already belong to is rejected",
     !!alreadyMember && /already a member/i.test(alreadyMember));

  // ============================================================
  // list_my_accounts as Bilal → both orgs, oldest first.
  // ============================================================
  const listed = await superClient.query("SELECT account_id, role FROM public.list_my_accounts()");
  ok("list_my_accounts returns both organizations",
     listed.rows.length === 2 && listed.rows[0].account_id === orgB && listed.rows[1].account_id === orgA);

  // ============================================================
  // Cross-tenant RLS enforcement (as role `authenticated`).
  // Seed one contact per org as superuser, then read as each user.
  // ============================================================
  const mkContact = async (ownerUserId, acct, phone) =>
    superClient.query(
      "INSERT INTO contacts (user_id, account_id, phone, name) VALUES ($1, $2, $3, $4)",
      [ownerUserId, acct, phone, phone]);
  await mkContact(uA, orgA, "+2348000000001");
  await mkContact(uB, orgB, "+2348000000002");

  const rlsClient = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
  await rlsClient.connect();

  const asUser = async (userId, sql, args = []) => {
    await rlsClient.query("SET ROLE authenticated");
    await rlsClient.query("SELECT set_config('nexora.test_uid', $1, false)", [userId]);
    try {
      return await rlsClient.query(sql, args);
    } finally {
      await rlsClient.query("RESET ROLE");
    }
  };

  const aSees = await asUser(uA, "SELECT phone FROM contacts");
  ok("Amina sees her own org's contacts", aSees.rows.some(r => r.phone === "+2348000000001"));
  ok("cross-tenant isolation: Amina CANNOT see Bilal's org contacts",
     !aSees.rows.some(r => r.phone === "+2348000000002"));

  const cSees = await asUser(uC, "SELECT phone FROM contacts");
  ok("cross-tenant isolation: unrelated Chidi sees NOTHING", cSees.rows.length === 0);

  const bSees = await asUser(uB, "SELECT phone FROM contacts");
  ok("Bilal (member of both) sees both orgs' contacts",
     bSees.rows.some(r => r.phone === "+2348000000001") && bSees.rows.some(r => r.phone === "+2348000000002"));

  // ============================================================
  // Member-role management: Amina promotes Bilal to admin of orgA,
  // then back to agent; transfer ownership to Bilal; transfer is
  // blocked for non-owners in orgB.
  // ============================================================
  await superClient.query("SELECT set_config('nexora.test_uid', $1, false)", [uA]);
  await superClient.query("SELECT public.set_member_role($1, $2, 'admin')", [orgA, uB]);
  let r = await superClient.query(
    "SELECT role FROM account_memberships WHERE account_id = $1 AND user_id = $2", [orgA, uB]);
  ok("set_member_role promotes Bilal to admin in orgA", r.rows[0].role === "admin");

  await superClient.query("SELECT public.transfer_account_ownership($1, $2)", [orgA, uB]);
  r = await superClient.query("SELECT owner_user_id FROM accounts WHERE id = $1", [orgA]);
  const aRole = await superClient.query(
    "SELECT role FROM account_memberships WHERE account_id = $1 AND user_id = $2", [orgA, uA]);
  const bRole = await superClient.query(
    "SELECT role FROM account_memberships WHERE account_id = $1 AND user_id = $2", [orgA, uB]);
  ok("ownership transfer updates accounts.owner_user_id", r.rows[0].owner_user_id === uB);
  ok("ownership transfer promotes target and demotes former owner",
     aRole.rows[0].role === "admin" && bRole.rows[0].role === "owner");

  // Former owner (now admin) cannot transfer again.
  let notOwner = null;
  try {
    await superClient.query("SELECT public.transfer_account_ownership($1, $2)", [orgA, uA]);
  } catch (err) { notOwner = err.message; }
  ok("only the OWNER can transfer ownership", !!notOwner && /owner/i.test(notOwner));

  // ============================================================
  // Removal integrity: Bilal (owner) creates a conversation in
  // orgA assigned to Amina; Amina (admin) is removed by Bilal...
  // simpler: Bilal removes Amina from orgA entirely.
  //   - Amina's orgA membership → 'removed'
  //   - Amina's assigned conversations in orgA → unassigned
  //   - Amina keeps nothing of orgA; Chidi's org untouched
  // ============================================================
  const contactA = await superClient.query(
    "SELECT id FROM contacts WHERE account_id = $1 LIMIT 1", [orgA]);
  await superClient.query(
    "INSERT INTO conversations (user_id, account_id, contact_id, status, assigned_agent_id) VALUES ($1, $2, $3, 'open', $4)",
    [uA, orgA, contactA.rows[0].id, uA]);

  await superClient.query("SELECT set_config('nexora.test_uid', $1, false)", [uB]);
  await superClient.query("SELECT public.remove_account_member($1, $2)", [orgA, uA]);

  const aminaStatus = await superClient.query(
    "SELECT status FROM account_memberships WHERE account_id = $1 AND user_id = $2", [orgA, uA]);
  ok("removed member's membership is marked 'removed'", aminaStatus.rows[0].status === "removed");

  const convo = await superClient.query(
    "SELECT assigned_agent_id FROM conversations WHERE account_id = $1", [orgA]);
  ok("removed member's conversations in the org are unassigned",
     convo.rows.length > 0 && convo.rows.every(r => r.assigned_agent_id === null));

  const aminaB = await superClient.query(
    "SELECT count(*)::int AS n FROM account_memberships WHERE user_id = $1 AND status = 'active'", [uA]);
  ok("removed member keeps their other organizations (personal org created if none)",
     aminaB.rows[0].n >= 1);

  const aSeesAfter = await asUser(uA, "SELECT phone FROM contacts WHERE account_id = $1", [orgA]);
  ok("removed member can no longer read the org's contacts (RLS)", aSeesAfter.rows.length === 0);

  const cMember = await superClient.query(
    "SELECT role FROM account_memberships WHERE account_id = $1 AND user_id = $2 AND status='active'", [orgC, uC]);
  ok("unrelated organizations are untouched by removal", cMember.rows[0]?.role === "owner");

  // ============================================================
  await rlsClient.end();
  await superClient.end();
  await ep.stop();

  const failures = results.filter(r => !r.pass);
  console.log(`\n${results.length - failures.length}/${results.length} acceptance checks passed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error("harness error:", err);
  process.exit(1);
});
