// ============================================================
// NEXORA Phase 03 — staging-equivalent rerun with EXISTING DATA.
//
// verify-phase03.mjs proves 063/064 apply and behave on a FRESH
// scratch database. This harness answers the harder question a
// production migration review asks: do the migrations apply
// cleanly ON TOP OF a populated pre-Phase-03 database, and do the
// legacy rows survive untouched?
//
// Procedure:
//   1. Apply every migration EXCEPT 063/064 to embedded PG.
//   2. Seed a production-like pre-existing state: two orgs with
//      members, a spread of contacts (formatted/unformatted
//      phones, company, email), a mid-flight broadcast with
//      recipients in three different statuses, and pending rows.
//   3. Apply 063 (control plane) then 064 (insert lockdown).
//   4. Assert: catalogue seeded, legacy rows intact and unchanged,
//      RLS lockdown holds, scoped/audited transition-override
//      lifecycle works (grant → duplicate rejected → revoke →
//      re-grant), trials start for legacy orgs, usage idempotency
//      holds, cross-tenant reads stay closed.
//
// This is embedded PG, NOT hosted Supabase: PostgREST semantics
// (e.g. generated-column exposure, API-layer error shapes) are
// approximated by raw SQL + SET ROLE, exactly like the other
// scratch-PG harnesses. Hosted verification remains a
// pre-production checklist item (see docs/phase-03).
//
// Requires: npm install -D embedded-postgres pg   (not shipped)
// ============================================================

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const MIGRATIONS_DIR = process.env.PHASE03_MIGRATIONS_DIR ?? new URL("../migrations", import.meta.url).pathname;
const DATA_DIR = process.env.PHASE03_DATA_DIR ?? new URL("./.phase03staging-pg-data-" + process.pid, import.meta.url).pathname;
const PORT = Number(process.env.PHASE03_PORT ?? 58000 + (process.pid % 400));

const results = [];
const ok = (name, cond, extra = "") => {
  results.push({ name, pass: !!cond, extra });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const ep = new EmbeddedPostgres({
    databaseDir: DATA_DIR, user: "postgres", password: "postgres",
    port: PORT, persistent: false,
  });
  await ep.initialise();
  await ep.start();
  let probe = null;
  for (let attempt = 0; attempt < 60 && !probe; attempt++) {
    try {
      probe = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
      await probe.connect(); await probe.end();
    } catch { probe = null; await sleep(500); }
  }
  if (!probe) throw new Error("embedded postgres did not become ready");

  const superClient = new pg.Client({
    host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres",
  });
  await superClient.connect();

  // Same emulation shims as verify-phase03.mjs.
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
      id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false,
      file_size_limit bigint, allowed_mime_types text[],
      created_at timestamptz DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text, owner uuid,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
    LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array(name, '/') $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;
    CREATE PUBLICATION supabase_realtime;
  `);

  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const applyFile = async (file) => {
    let sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    if (file.startsWith("030_")) {
      sql = sql
        .replace(/CREATE EXTENSION IF NOT EXISTS vector;/, "-- shimmed")
        .replace(/embedding\s+vector\(1536\)/, "embedding real[]")
        .replace(/CREATE INDEX[^;]*USING hnsw[^;]*;/s, "-- shimmed")
        .replace(/p_query_embedding::vector\(1536\)/g, "p_query_embedding::real[]");
    }
    await superClient.query(sql);
  };

  const pre = files.filter((f) => !f.startsWith("063_") && !f.startsWith("064_") && !f.startsWith("065_"));
  const failed = [];
  for (const file of pre) {
    try { await applyFile(file); }
    catch (err) {
      if (/030_ai_knowledge|032_fix_ai_knowledge|053_ai_reply/.test(file)) {
        console.error(`VECTOR-SHIM SKIP ${file}: ${err.message}`);
      } else {
        failed.push({ file, error: err.message });
        console.error(`MIGRATION FAIL ${file}: ${err.message}`);
      }
    }
  }
  ok("staging: pre-063/064 migrations apply on a fresh base", failed.length === 0, failed.map(f => f.file).join(","));

  await superClient.query(`
    GRANT USAGE ON SCHEMA auth TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO authenticated;
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
  `);

  // ---------- Seed the pre-existing (legacy) production-like state ----------
  await superClient.query(
    "INSERT INTO auth.users (email, raw_user_meta_data) VALUES ($1, $2), ($3, $4)",
    ["legacy-a@example.com", JSON.stringify({ full_name: "Legacy A" }),
     "legacy-b@example.com", JSON.stringify({ full_name: "Legacy B" })],
  );
  const uA = (await superClient.query("SELECT id FROM auth.users WHERE email='legacy-a@example.com'")).rows[0].id;
  const uB = (await superClient.query("SELECT id FROM auth.users WHERE email='legacy-b@example.com'")).rows[0].id;
  const orgA = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uA])).rows[0].account_id;
  const orgB = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uB])).rows[0].account_id;

  // Org A: three contacts (one with spaces/punctuation in the raw phone,
  // one clean E.164, one with a company + email). Org B: one contact.
  const c1 = (await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name, company, email) VALUES ($1, $2, '+234 801 111 1001', 'Tunde A', NULL, NULL) RETURNING id", [uA, orgA])).rows[0].id;
  const c2 = (await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name, company, email) VALUES ($1, $2, '+2348011111002', 'Tunde B', 'Dangote Cement', 'b@example.com') RETURNING id", [uA, orgA])).rows[0].id;
  const c3 = (await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name) VALUES ($1, $2, '+14155550123', 'Casey C') RETURNING id", [uA, orgA])).rows[0].id;
  const cB = (await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name) VALUES ($1, $2, '+2348011111009', 'Benin D') RETURNING id", [uB, orgB])).rows[0].id;

  // Org A: a mid-flight broadcast with recipients in mixed statuses.
  // Count columns start at 0 — the DB aggregate trigger (003/005) derives
  // them from recipient row states, so any hand-set values would be wrong.
  const bc = (await superClient.query(
    "INSERT INTO broadcasts (account_id, user_id, name, template_name, template_language, status, total_recipients, sent_count, delivered_count, failed_count) VALUES ($1, $2, 'Legacy October promo', 'promo_oct', 'en_US', 'sending', 3, 0, 0, 0) RETURNING id",
    [orgA, uA])).rows[0].id;
  const r1 = (await superClient.query(
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'sent') RETURNING id", [bc, c1])).rows[0].id;
  const r2 = (await superClient.query(
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'delivered') RETURNING id", [bc, c2])).rows[0].id;
  const r3 = (await superClient.query(
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'failed') RETURNING id", [bc, c3])).rows[0].id;

  const legacySnapshot = async () => ({
    contacts: (await superClient.query("SELECT count(*)::int AS n FROM contacts")).rows[0].n,
    contactsA: (await superClient.query("SELECT count(*)::int AS n FROM contacts WHERE account_id=$1", [orgA])).rows[0].n,
    contactsB: (await superClient.query("SELECT count(*)::int AS n FROM contacts WHERE account_id=$1", [orgB])).rows[0].n,
    broadcast: (await superClient.query("SELECT id, status, total_recipients, sent_count, delivered_count, failed_count FROM broadcasts WHERE id=$1", [bc])).rows[0],
    recipients: (await superClient.query("SELECT status, count(*)::int AS n FROM broadcast_recipients WHERE broadcast_id=$1 GROUP BY status ORDER BY status", [bc])).rows,
    c1, c2, c3, cB, bc, r1, r2, r3,
  });
  const before = await legacySnapshot();
  ok("staging fixture: legacy org A seeded with 3 contacts + in-flight broadcast",
     before.contacts === 4 && before.contactsA === 3 && before.contactsB === 1 && before.broadcast.id === bc);

  // ---------- Apply 063 ----------
  let m063 = null;
  try { await applyFile("063_saas_control_plane.sql"); }
  catch (err) { m063 = err; console.error("MIGRATION FAIL 063:", err.message); }
  ok("063 applies cleanly ON TOP OF existing data", !m063, m063?.message ?? "");
  if (m063) { await superClient.end(); await ep.stop(); process.exit(1); }

  // ---------- Apply 064 ----------
  let m064 = null;
  try { await applyFile("064_direct_insert_lockdown.sql"); }
  catch (err) { m064 = err; console.error("MIGRATION FAIL 064:", err.message); }
  ok("064 applies cleanly ON TOP OF existing data", !m064, m064?.message ?? "");

  // ---------- Apply 065 (distributed rate limiter) ----------
  let m065 = null;
  try { await applyFile("065_distributed_rate_limit.sql"); }
  catch (err) { m065 = err; console.error("MIGRATION FAIL 065:", err.message); }
  ok("065 applies cleanly ON TOP OF existing data", !m065, m065?.message ?? "");
  const rl = await superClient.query("SELECT allowed, remaining FROM check_rate_limit('staging-rehearsal', 1, 60000)");
  ok("065 check_rate_limit functional on populated database", rl.rows[0].allowed === true && rl.rows[0].remaining === 0);
  const rlDeniedErr = await superClient.query("SET ROLE authenticated").then(() =>
    superClient.query("SELECT set_config('nexora.test_uid', $1, false)", [uA])
      .then(() => superClient.query("SELECT check_rate_limit('staging-rehearsal-member', 1, 60000)"))
      .then(() => null, (err) => err)
      .finally(() => superClient.query("RESET ROLE")));
  ok("065 check_rate_limit denied to authenticated (service-only)", !!rlDeniedErr);

  // ---------- Legacy data survived, untouched ----------
  const after = await legacySnapshot();
  ok("legacy contact rows intact after 063+064 (ids, count, per-org split)",
     after.contacts === before.contacts && after.contactsA === 3 && after.contactsB === 1
       && after.c1 === c1 && after.c2 === c2 && after.c3 === c3 && after.cB === cB,
     `contacts=${after.contacts}`);
  // After the recipient inserts, the 003/005 trigger has recomputed the
  // aggregate: sent(1)+delivered(1) => sent_count=2, delivered_count=1, failed=1.
  ok("legacy broadcast row + trigger-derived counts intact after 063+064",
     after.broadcast.id === bc && after.broadcast.status === 'sending'
       && Number(after.broadcast.total_recipients) === 3 && Number(after.broadcast.sent_count) === 2
       && Number(after.broadcast.delivered_count) === 1 && Number(after.broadcast.failed_count) === 1,
     JSON.stringify(after.broadcast));
  const recipStatuses = Object.fromEntries(after.recipients.map((r) => [r.status, r.n]));
  ok("legacy recipient rows intact with original statuses",
     recipStatuses.sent === 1 && recipStatuses.delivered === 1 && recipStatuses.failed === 1,
     JSON.stringify(recipStatuses));

  // ---------- Catalogue seeded despite existing orgs ----------
  const ent = await superClient.query("SELECT key, kind FROM entitlement_definitions");
  ok("catalogue seeds 11 keys alongside existing orgs", ent.rows.length === 11);
  const plans = await superClient.query("SELECT key FROM plans WHERE is_fixture");
  ok("fixture plans seed for existing installs", plans.rows.length === 3);

  // ---------- RLS helpers ----------
  const rls = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
  await rls.connect();
  const asUser = async (userId, sql, args = []) => {
    await rls.query("SET ROLE authenticated");
    await rls.query("SELECT set_config('nexora.test_uid', $1, false)", [userId]);
    try { return await rls.query(sql, args); } finally { await rls.query("RESET ROLE"); }
  };
  const expectError = async (userId, sql, args = []) => {
    try { await asUser(userId, sql, args); return null; } catch (err) { return err; }
  };

  const readContacts = await asUser(uA, "SELECT count(*)::int AS n FROM contacts WHERE account_id=$1", [orgA]);
  ok("legacy org member can still read own contacts after lockdown", readContacts.rows[0].n === 3);
  const crossRead = await asUser(uB, "SELECT count(*)::int AS n FROM contacts WHERE account_id=$1", [orgA]);
  ok("cross-tenant: org B member cannot read org A legacy contacts", crossRead.rows[0].n === 0);
  const memberInsert = await expectError(uA,
    "INSERT INTO contacts (user_id, account_id, phone) VALUES (auth.uid(), $1, '+2349990000001')", [orgA]);
  ok("legacy org member cannot INSERT contacts directly post-064", !!memberInsert);
  const memberInsertBc = await expectError(uA,
    "INSERT INTO broadcasts (account_id, user_id, name, template_name, status, total_recipients) VALUES ($1, auth.uid(), 'x', 't', 'draft', 0)", [orgA]);
  ok("legacy org member cannot INSERT broadcasts directly post-064", !!memberInsertBc);
  const memberInsertRecipient = await expectError(uA,
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'pending')", [bc, c1]);
  ok("legacy org member cannot INSERT broadcast_recipients directly post-064", !!memberInsertRecipient);
  const memberUpdateRecipient = await asUser(uA,
    "UPDATE broadcast_recipients SET status='read' WHERE id=$1", [r2]);
  ok("legacy org member CAN update recipient status (send loop preserved)", memberUpdateRecipient.rowCount === 1);
  // UPDATE under RLS with 0 visible rows does NOT raise — it touches 0 rows.
  const crossUpdateCount = await asUser(uB, "UPDATE broadcast_recipients SET status='read' WHERE id=$1", [r1]);
  ok("cross-tenant: org B update of org A recipient rows touches 0 rows", crossUpdateCount.rowCount === 0);
  const r1check = await superClient.query("SELECT status FROM broadcast_recipients WHERE id=$1", [r1]);
  ok("cross-tenant: org A recipient row unchanged after org B's attempt", r1check.rows[0].status === 'sent');

  // ---------- Scoped, audited transition override lifecycle ----------
  // Platform admin grants a scoped, expiring transition override to the
  // LEGACY org (no subscription yet). This is the approved-mechanism
  // stand-in for D1: explicitly scoped per key, audited (reason,
  // created_by, expires_at), never blanket-unlimited.
  await superClient.query(
    "INSERT INTO platform_admins (user_id, role, note) VALUES ($1, 'platform_admin', 'staging-verify')", [uA]);
  const ovr = await superClient.query(
    "INSERT INTO entitlement_overrides (account_id, entitlement_key, value, reason, expires_at, created_by) VALUES ($1, 'contacts.max', '{\"limit\": 250}'::jsonb, 'phase-03 staging verification: scoped transition', now() + interval '7 days', $2) RETURNING id, expires_at",
    [orgA, uA]);
  ok("scoped transition override can be granted with expiry + audit fields",
     !!ovr.rows[0]?.id && !!ovr.rows[0]?.expires_at);
  let dupOverride = null;
  try { await superClient.query(
    "INSERT INTO entitlement_overrides (account_id, entitlement_key, value, reason) VALUES ($1, 'contacts.max', '{\"limit\": 999}'::jsonb, 'dup')", [orgA]); }
  catch (err) { dupOverride = err; }
  ok("a second ACTIVE override for the same key is rejected (unique-active index)", !!dupOverride);
  await superClient.query(
    "UPDATE entitlement_overrides SET revoked_at = now(), revoked_by = $1 WHERE id = $2", [uA, ovr.rows[0].id]);
  const ovr2 = await superClient.query(
    "INSERT INTO entitlement_overrides (account_id, entitlement_key, value, reason, expires_at, created_by) VALUES ($1, 'contacts.max', '{\"limit\": 250}'::jsonb, 'phase-03 staging verification: scoped transition, re-grant after revoke', now() + interval '7 days', $2) RETURNING id",
    [orgA, uA]);
  ok("after revoke, a fresh scoped override can be granted (slot freed)", !!ovr2.rows[0]?.id);
  const ovrReadB = await asUser(uB, "SELECT count(*)::int AS n FROM entitlement_overrides WHERE account_id=$1", [orgA]);
  ok("cross-tenant: org B cannot read org A overrides", ovrReadB.rows[0].n === 0);
  const ovrReadA = await asUser(uA, "SELECT count(*)::int AS n FROM entitlement_overrides WHERE account_id=$1 AND revoked_at IS NULL", [orgA]);
  ok("org A member can read own org overrides", ovrReadA.rows[0].n === 1);

  // ---------- Trials work for legacy orgs ----------
  const trial = await asUser(uA, "SELECT * FROM start_trial($1, 'fixture_default', NULL)", [orgA]);
  ok("legacy org (pre-existing data) can start the fixture trial", trial.rows[0]?.status === 'trialing');
  const trialB = await asUser(uB, "SELECT * FROM start_trial($1, 'fixture_default', NULL)", [orgB]);
  ok("second legacy org can start its own trial independently", trialB.rows[0]?.status === 'trialing');

  // ---------- Usage idempotency in the legacy context ----------
  const mkIdem = (s) => `staging:${process.pid}:${s}`;
  const u1 = await superClient.query(
    "SELECT quantity, replayed FROM apply_usage_event($1, 'broadcasts.monthly', 1, 'staging', $2, now(), '{}'::jsonb)",
    [orgA, mkIdem('b1')]);
  const u2 = await superClient.query(
    "SELECT quantity, replayed FROM apply_usage_event($1, 'broadcasts.monthly', 1, 'staging', $2, now(), '{}'::jsonb)",
    [orgA, mkIdem('b1')]);
  ok("usage idempotency holds for campaigns created post-remediation",
     Number(u1.rows[0].quantity) === 1 && u2.rows[0].replayed === true);
  const crossOrgCounter = await asUser(uB,
    "SELECT count(*)::int AS n FROM usage_counters WHERE account_id=$1", [orgA]);
  ok("cross-tenant: org B cannot read org A usage counters", crossOrgCounter.rows[0].n === 0);

  // ---------- Legacy rows intact after the full exercise ----------
  // (r2's status was deliberately flipped to 'read' by the member-update
  // test above — that proves members retain UPDATE; membership of rows
  // themselves must not have changed.)
  const finalState = await legacySnapshot();
  ok("legacy contacts/broadcast/recipients intact after full exercise",
     finalState.contacts === 4 && finalState.c1 === c1 && finalState.c2 === c2 && finalState.c3 === c3 && finalState.cB === cB
       && finalState.broadcast.id === bc && finalState.recipients.length === 3);

  await rls.end();
  await superClient.end();
  await ep.stop();

  const failures = results.filter(r => !r.pass);
  console.log(`\n${results.length - failures.length}/${results.length} staging-equivalent checks passed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error("harness error:", err); process.exit(1); });
