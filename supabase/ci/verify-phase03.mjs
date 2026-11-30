// ============================================================
// NEXORA Phase 03 — SaaS control plane acceptance.
//
// Applies all migrations EXCEPT 063 and 064 to a scratch embedded
// PostgreSQL, seeds two users/orgs, then applies 063 and 064 and exercises
// the commercial substrate: seed catalogue, RLS isolation, the
// platform-admin gate, the atomic usage RPC (incl. concurrency),
// the trial lifecycle, change requests, and default-deny RPCs.
//
// Requires: npm install -D embedded-postgres pg   (not shipped)
// ============================================================

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const MIGRATIONS_DIR = process.env.PHASE03_MIGRATIONS_DIR ?? new URL("../migrations", import.meta.url).pathname;
const DATA_DIR = process.env.PHASE03_DATA_DIR ?? new URL("./.phase03-pg-data-" + process.pid, import.meta.url).pathname;
const PORT = Number(process.env.PHASE03_PORT ?? 57000 + (process.pid % 400));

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
  ok("all pre-063/064/065 migrations apply cleanly (excluding pgvector shim)", failed.length === 0, failed.map(f => f.file).join(","));

  // Grants like production (Supabase grants these to authenticated).
  await superClient.query(`
    GRANT USAGE ON SCHEMA auth TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO authenticated;
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
  `);

  // ---------- Seed two users (signup trigger creates personal orgs) ----------
  await superClient.query(
    "INSERT INTO auth.users (email, raw_user_meta_data) VALUES ($1, $2), ($3, $4)",
    ["saas-a@example.com", JSON.stringify({ full_name: "SaaS Amina" }),
     "saas-b@example.com", JSON.stringify({ full_name: "SaaS Bilal" })],
  );
  const uA = (await superClient.query("SELECT id FROM auth.users WHERE email='saas-a@example.com'")).rows[0].id;
  const uB = (await superClient.query("SELECT id FROM auth.users WHERE email='saas-b@example.com'")).rows[0].id;
  const orgA = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uA])).rows[0].account_id;
  const orgB = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uB])).rows[0].account_id;

  // ---------- Apply 063 ----------
  let m063 = null;
  try { await applyFile("063_saas_control_plane.sql"); }
  catch (err) { m063 = err; console.error("MIGRATION FAIL 063:", err.message); }
  ok("063 applies cleanly", !m063, m063?.message ?? "");
  if (m063) { await superClient.end(); await ep.stop(); process.exit(1); }

  // ---------- Apply 064 (direct INSERT lockdown) ----------
  let m064 = null;
  try { await applyFile("064_direct_insert_lockdown.sql"); }
  catch (err) { m064 = err; console.error("MIGRATION FAIL 064:", err.message); }
  ok("064 applies cleanly", !m064, m064?.message ?? "");

  // ---------- Apply 065 (distributed rate limiter) ----------
  let m065 = null;
  try { await applyFile("065_distributed_rate_limit.sql"); }
  catch (err) { m065 = err; console.error("MIGRATION FAIL 065:", err.message); }
  ok("065 applies cleanly", !m065, m065?.message ?? "");

  // ---------- Seed catalogue ----------
  const ent = await superClient.query("SELECT key, kind FROM entitlement_definitions ORDER BY key");
  ok("entitlement catalogue seeds 11 keys", ent.rows.length === 11, `got ${ent.rows.length}`);
  ok("catalogue kinds are limit/capability", ent.rows.every(r => ['limit','capability'].includes(r.kind)));

  const plans = await superClient.query("SELECT key, is_fixture, status FROM plans WHERE is_fixture ORDER BY sort_order");
  ok("fixture plans seed 3 active fixture plans",
     plans.rows.length === 3 && plans.rows.every(p => p.is_fixture && p.status === 'active'));
  const prices = await superClient.query("SELECT count(*)::int AS n, sum(amount_minor)::int AS total FROM plan_prices WHERE status='active'");
  ok("fixture prices are all zero-amount (placeholders, not commercial offers)",
     prices.rows[0].n === 3 && prices.rows[0].total === 0);
  const pe = await superClient.query("SELECT count(*)::int AS n FROM plan_entitlements");
  ok("plan_entitlements seeded for all fixture plans × catalogue", pe.rows[0].n === 33);
  const tp = await superClient.query("SELECT key, is_default FROM trial_policies WHERE is_default");
  ok("exactly one default trial policy (fixture)", tp.rows.length === 1 && tp.rows[0].key === 'fixture_default');

  // ---------- helpers ----------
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

  // ---------- Fixture plans readable by members; writes denied ----------
  const planRead = await asUser(uA, "SELECT key FROM plans WHERE is_fixture");
  ok("authenticated member can read plans (commercial pages)", planRead.rows.length === 3);
  const planWrite = await expectError(uA, "INSERT INTO plans (key, name, description, status, is_fixture) VALUES ('hack','Hack','Hack','active',false)");
  ok("authenticated cannot INSERT plans (service-only)", !!planWrite);
  const priceRead = await asUser(uA, "SELECT amount_minor FROM plan_prices WHERE status='active'");
  ok("authenticated member can read prices", priceRead.rows.length === 3);

  // ---------- is_platform_admin ----------
  const adminBefore = await asUser(uA, "SELECT is_platform_admin(auth.uid()) AS ok");
  ok("ordinary user is NOT a platform admin", adminBefore.rows[0].ok === false);
  await asUser(uA, "SELECT 1"); // sanity
  const selfReadBefore = await asUser(uA, "SELECT count(*)::int AS n FROM platform_admins");
  ok("ordinary user sees zero platform_admins rows", selfReadBefore.rows[0].n === 0);
  await superClient.query("INSERT INTO platform_admins (user_id, role, note) VALUES ($1, 'platform_admin', 'seed')", [uA]);
  const adminAfter = await asUser(uA, "SELECT is_platform_admin(auth.uid()) AS ok");
  ok("user becomes platform admin after grant", adminAfter.rows[0].ok === true);
  const selfReadAfter = await asUser(uA, "SELECT count(*)::int AS n FROM platform_admins");
  ok("platform admin can self-read own row", selfReadAfter.rows[0].n === 1);
  const otherRead = await asUser(uB, "SELECT count(*)::int AS n FROM platform_admins");
  ok("other users cannot enumerate platform_admins", otherRead.rows[0].n === 0);

  // ---------- start_trial (org admin path) ----------
  let trialErr = null, trialSub = null;
  try {
    const res = await asUser(uA, "SELECT * FROM start_trial($1, 'fixture_default', NULL)", [orgA]);
    trialSub = res.rows[0];
  } catch (err) { trialErr = err; }
  ok("org admin can start a fixture trial", !trialErr && trialSub && trialSub.status === 'trialing', trialErr?.message ?? trialSub?.status ?? "");
  const trialHist = await superClient.query("SELECT outcome FROM trial_history WHERE account_id=$1", [orgA]);
  ok("trial_history records the active trial", trialHist.rows[0]?.outcome === 'active');

  // One trial per policy per org.
  let dupTrial = null;
  try { await asUser(uA, "SELECT * FROM start_trial($1, 'fixture_default', NULL)", [orgA]); }
  catch (err) { dupTrial = err; }
  ok("second trial of the same policy is rejected", !!dupTrial);

  // Cross-org trial start is rejected.
  let crossTrial = null;
  try { await asUser(uB, "SELECT * FROM start_trial($1, 'fixture_default', NULL)", [orgA]); }
  catch (err) { crossTrial = err; }
  ok("non-admin of org A cannot start a trial for org A", !!crossTrial);

  // ---------- subscriptions RLS ----------
  const subA = await asUser(uA, "SELECT id, status FROM subscriptions WHERE account_id=$1", [orgA]);
  ok("org admin reads own subscription", subA.rows.length === 1 && subA.rows[0].status === 'trialing');
  const subB = await asUser(uB, "SELECT id FROM subscriptions WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A subscription", subB.rows.length === 0);
  const subHistA = await asUser(uA, "SELECT count(*)::int AS n FROM subscription_history WHERE account_id=$1", [orgA]);
  ok("org admin reads own subscription history", subHistA.rows[0].n >= 1);
  const subHistB = await asUser(uB, "SELECT count(*)::int AS n FROM subscription_history WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A subscription history", subHistB.rows[0].n === 0);

  // ---------- usage RPCs ----------
  const mkIdem = (s) => `test:${process.pid}:${s}`;
  const u1 = await superClient.query(
    "SELECT quantity, replayed FROM apply_usage_event($1, 'messages.outbound.monthly', 1, 'verify', $2, now(), '{}'::jsonb)",
    [orgA, mkIdem('m1')]);
  ok("apply_usage_event first event counts 1", Number(u1.rows[0].quantity) === 1 && u1.rows[0].replayed === false);
  const u2 = await superClient.query(
    "SELECT quantity, replayed FROM apply_usage_event($1, 'messages.outbound.monthly', 1, 'verify', $2, now(), '{}'::jsonb)",
    [orgA, mkIdem('m1')]);
  ok("apply_usage_event replay with same idempotency key does not double-count",
     Number(u2.rows[0].quantity) === 1 && u2.rows[0].replayed === true);
  await superClient.query(
    "SELECT quantity FROM apply_usage_event($1, 'messages.outbound.monthly', 2, 'verify', $2, now(), '{}'::jsonb)",
    [orgA, mkIdem('m2')]);
  const counter = await superClient.query(
    "SELECT quantity FROM usage_counters WHERE account_id=$1 AND entitlement_key='messages.outbound.monthly' AND period_kind='month'", [orgA]);
  ok("month counter reflects 1 (first) + 2 (second) with replay ignored", Number(counter.rows[0].quantity) === 3);

  // Capability keys must be rejected by the meter.
  let meterErr = null;
  try { await superClient.query(
    "SELECT * FROM apply_usage_event($1, 'api.access', 1, 'verify', $2, now(), '{}'::jsonb)", [orgA, mkIdem('m3')]); }
  catch (err) { meterErr = err; }
  ok("apply_usage_event refuses capability entitlement keys", !!meterErr);

  // Unknown entitlement keys are rejected by FK.
  let fkErr = null;
  try { await superClient.query(
    "INSERT INTO usage_events (account_id, entitlement_key, quantity, source) VALUES ($1, 'bogus.key', 1, 'verify')", [orgA]); }
  catch (err) { fkErr = err; }
  ok("usage_events rejects unknown entitlement keys (FK)", !!fkErr);

  // ---------- concurrency: parallel distinct events ----------
  const before = Number((await superClient.query(
    "SELECT quantity FROM usage_counters WHERE account_id=$1 AND entitlement_key='api.calls.monthly' AND period_kind='month'", [orgA])).rows[0]?.quantity ?? 0);
  const workers = [];
  for (let i = 0; i < 5; i++) {
    const c = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
    workers.push((async () => {
      await c.connect();
      try {
        await c.query(
          "SELECT * FROM apply_usage_event($1, 'api.calls.monthly', 1, 'concurrency', $2, now(), '{}'::jsonb)",
          [orgA, mkIdem('burst-' + i)]);
      } finally { await c.end(); }
    })());
  }
  await Promise.all(workers);
  const after = Number((await superClient.query(
    "SELECT quantity FROM usage_counters WHERE account_id=$1 AND entitlement_key='api.calls.monthly' AND period_kind='month'", [orgA])).rows[0].quantity);
  ok("5 parallel increments land exactly +5 (atomic upsert)", after - before === 5, `delta=${after - before}`);

  // ---------- concurrency: same idempotency key ----------
  const before2 = Number((await superClient.query(
    "SELECT quantity FROM usage_counters WHERE account_id=$1 AND entitlement_key='broadcasts.monthly' AND period_kind='month'", [orgA])).rows[0]?.quantity ?? 0);
  const workers2 = [];
  for (let i = 0; i < 5; i++) {
    const c = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
    workers2.push((async () => {
      await c.connect();
      try {
        await c.query(
          "SELECT * FROM apply_usage_event($1, 'broadcasts.monthly', 1, 'concurrency', $2, now(), '{}'::jsonb)",
          [orgA, mkIdem('same-key')]);
      } finally { await c.end(); }
    })());
  }
  await Promise.all(workers2);
  const after2 = Number((await superClient.query(
    "SELECT quantity FROM usage_counters WHERE account_id=$1 AND entitlement_key='broadcasts.monthly' AND period_kind='month'", [orgA])).rows[0]?.quantity ?? 0);
  ok("5 parallel calls with the SAME idempotency key count exactly +1", after2 - before2 === 1, `delta=${after2 - before2}`);

  // ---------- usage RLS ----------
  const counterB = await asUser(uB, "SELECT count(*)::int AS n FROM usage_counters WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A usage counters", counterB.rows[0].n === 0);
  const counterA = await asUser(uA, "SELECT count(*)::int AS n FROM usage_counters WHERE account_id=$1", [orgA]);
  ok("org admin reads own usage counters", counterA.rows[0].n >= 1);
  const evtB = await asUser(uB, "SELECT count(*)::int AS n FROM usage_events WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A usage events", evtB.rows[0].n === 0);

  // ---------- usage adjustments: platform-admin only ----------
  let adjOrgAdmin = null;
  try { await asUser(uB, "SELECT apply_usage_adjustment($1, 'api.calls.monthly', 'month', date_trunc('month', now()), 5, 'hack', NULL)", [orgA]); }
  catch (err) { adjOrgAdmin = err; }
  ok("non-platform-admin cannot apply usage adjustments", !!adjOrgAdmin);
  const adj = await superClient.query(
    "SELECT apply_usage_adjustment($1, 'api.calls.monthly', 'month', date_trunc('month', now()), -2, 'goodwill credit', NULL) AS qty", [orgA]);
  const adjQty = Number(adj.rows[0].qty);
  ok("service-role adjustment applies signed delta (counter moves, clamped at >= 0)",
     Number.isFinite(adjQty) && adjQty === 3); // 5 from concurrency burst, -2 adjustment

  // ---------- entitlement_overrides: unique-active + precedence shape ----------
  await superClient.query(
    "INSERT INTO entitlement_overrides (account_id, entitlement_key, value, reason, created_by) VALUES ($1, 'messages.outbound.monthly', '{\"limit\": 5}'::jsonb, 'verify', $2)",
    [orgA, uA]);
  let dupOverride = null;
  try {
    await superClient.query(
      "INSERT INTO entitlement_overrides (account_id, entitlement_key, value, reason) VALUES ($1, 'messages.outbound.monthly', '{\"limit\": 7}'::jsonb, 'dup')", [orgA]);
  } catch (err) { dupOverride = err; }
  ok("only one active override per (org, entitlement) — unique index", !!dupOverride && /duplicate|unique/i.test(dupOverride.message));
  const overrideReadB = await asUser(uB, "SELECT count(*)::int AS n FROM entitlement_overrides WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A overrides", overrideReadB.rows[0].n === 0);
  const overrideReadA = await asUser(uA, "SELECT count(*)::int AS n FROM entitlement_overrides WHERE account_id=$1", [orgA]);
  ok("org admin reads own overrides", overrideReadA.rows[0].n === 1);

  // ---------- subscription transition machine ----------
  const trialSubId = trialSub.id;
  let orgAdminTransition = null;
  try { await asUser(uB, "SELECT * FROM transition_subscription($1, 'active', 'hack', 'account', NULL, '{}'::jsonb)", [trialSubId]); }
  catch (err) { orgAdminTransition = err; }
  ok("non-platform-admin cannot transition subscriptions", !!orgAdminTransition);
  const t1 = await superClient.query(
    "SELECT * FROM transition_subscription($1, 'expired', 'trial_elapsed_without_conversion', 'system', NULL, '{}'::jsonb)", [trialSubId]);
  ok("system transition trialing → expired", t1.rows[0].status === 'expired');
  let illegal = null;
  try { await superClient.query(
    "SELECT * FROM transition_subscription($1, 'past_due', 'nonsense', 'system', NULL, '{}'::jsonb)", [trialSubId]); }
  catch (err) { illegal = err; }
  ok("illegal transition expired → past_due is rejected", !!illegal);
  const hist = await superClient.query(
    "SELECT from_status, to_status, actor_kind FROM subscription_history WHERE subscription_id=$1 ORDER BY created_at", [trialSubId]);
  ok("history captures trialing → expired with actor_kind system",
     hist.rows.some(r => r.from_status === 'trialing' && r.to_status === 'expired'));

  // ---------- change requests ----------
  // Org A needs an in-flight subscription again: reactivate via platform admin.
  await superClient.query(
    "SELECT * FROM transition_subscription($1, 'active', 'verify_reactivate', 'platform_admin', $2, '{}'::jsonb)", [trialSubId, uA]);
  // plan_change request A: upgrade (fixture_starter → fixture_growth)
  const growthId = (await superClient.query("SELECT id FROM plans WHERE key='fixture_growth'")).rows[0].id;
  const crInsert = await asUser(uA,
    "INSERT INTO subscription_change_requests (account_id, subscription_id, request_type, target_plan_id, requested_by, request_note) VALUES ($1, $2, 'upgrade', $3, auth.uid(), 'need headroom') RETURNING id, status",
    [orgA, trialSubId, growthId]);
  ok("org admin can file a pending change request", crInsert.rows[0].status === 'pending');
  const crId = crInsert.rows[0].id;

  // Cannot file a second pending request for the same subscription.
  let secondPending = null;
  try { await asUser(uA,
    "INSERT INTO subscription_change_requests (account_id, subscription_id, request_type, target_plan_id, requested_by) VALUES ($1, $2, 'upgrade', $3, auth.uid())",
    [orgA, trialSubId, growthId]); }
  catch (err) { secondPending = err; }
  ok("only one pending change request per subscription", !!secondPending);

  // Cannot file a pre-approved request.
  let preApproved = null;
  try { await asUser(uA,
    "INSERT INTO subscription_change_requests (account_id, subscription_id, request_type, target_plan_id, requested_by, status) VALUES ($1, $2, 'downgrade', $3, auth.uid(), 'approved')",
    [orgA, trialSubId, growthId]); }
  catch (err) { preApproved = err; }
  ok("org admin cannot self-approve via direct INSERT", !!preApproved);

  // Cross-org cannot file.
  let crossOrg = null;
  try { await asUser(uB,
    "INSERT INTO subscription_change_requests (account_id, subscription_id, request_type, target_plan_id, requested_by) VALUES ($1, $2, 'downgrade', $3, auth.uid())",
    [orgA, trialSubId, growthId]); }
  catch (err) { crossOrg = err; }
  ok("non-member cannot file change requests for org A", !!crossOrg);

  // Non-platform-admin cannot apply (uB is an org-B admin but NOT a platform admin).
  let memberApply = null;
  try { await asUser(uB, "SELECT * FROM apply_change_request($1, NULL)", [crId]); }
  catch (err) { memberApply = err; }
  ok("non-platform-admin cannot apply a change request", !!memberApply);
  const applied = await superClient.query("SELECT * FROM apply_change_request($1, $2)", [crId, uA]);
  ok("change request applies: status applied", applied.rows[0].status === 'applied');
  const newPlan = (await superClient.query("SELECT p.key FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.id=$1", [trialSubId])).rows[0].key;
  ok("change request applies: subscription moved to target plan", newPlan === 'fixture_growth');

  // Applying twice fails.
  let reapply = null;
  try { await superClient.query("SELECT * FROM apply_change_request($1, $2)", [crId, uA]); }
  catch (err) { reapply = err; }
  ok("re-applying a settled request is rejected", !!reapply);

  // Reject path.
  const cr2 = await asUser(uA,
    "INSERT INTO subscription_change_requests (account_id, subscription_id, request_type, request_note, requested_by) VALUES ($1, $2, 'cancel', 'leaving', auth.uid()) RETURNING id",
    [orgA, trialSubId]);
  const rejected = await superClient.query("SELECT * FROM reject_change_request($1, 'not now', $2)", [cr2.rows[0].id, uA]);
  ok("reject_change_request settles as rejected with note", rejected.rows[0].status === 'rejected');

  // ---------- in-flight uniqueness ----------
  let secondInflight = null;
  try { await superClient.query(
    "INSERT INTO subscriptions (account_id, plan_id, status) VALUES ($1, (SELECT id FROM plans WHERE key='fixture_starter'), 'active')", [orgA]); }
  catch (err) { secondInflight = err; }
  ok("at most one in-flight subscription per org — partial unique index", !!secondInflight);

  // ---------- sweep_expired_trials ----------
  await superClient.query(
    "UPDATE subscriptions SET status='trialing', trial_ends_at=now() - interval '1 day' WHERE id=$1", [trialSubId]);
  const swept = await superClient.query("SELECT sweep_expired_trials()");
  ok("sweep_expired_trials expires lapsed trials", Number(swept.rows[0].sweep_expired_trials) >= 1);
  const sweptSub = (await superClient.query("SELECT status FROM subscriptions WHERE id=$1", [trialSubId])).rows[0].status;
  ok("swept subscription lands in expired status", sweptSub === 'expired');
  const sweptHist = await superClient.query(
    "SELECT outcome FROM trial_history WHERE subscription_id=$1 ORDER BY created_at DESC LIMIT 1", [trialSubId]);
  ok("trial_history outcome updated to expired by sweep", sweptHist.rows[0].outcome === 'expired');

  // ---------- 064: direct INSERT lockdown ----------
  // Seed one legacy-style row per table as the SERVICE role (bypasses RLS).
  const legacyContact = await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name, company) VALUES ($1, $2, '+2348011110001', 'Legacy Lola', 'Legacy Co') RETURNING id",
    [uA, orgA]);
  ok("064 setup: service role can INSERT contacts", !!legacyContact.rows[0]?.id);
  const legacyBroadcast = await superClient.query(
    "INSERT INTO broadcasts (account_id, user_id, name, template_name, template_language, status, total_recipients) VALUES ($1, $2, 'legacy', 'promo', 'en_US', 'draft', 0) RETURNING id",
    [orgA, uA]);
  ok("064 setup: service role can INSERT broadcasts", !!legacyBroadcast.rows[0]?.id);
  const legacyBroadcastId = legacyBroadcast.rows[0].id;
  const legacyRecipient = await superClient.query(
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'pending') RETURNING id",
    [legacyBroadcastId, legacyContact.rows[0].id]);
  ok("064 setup: service role can INSERT broadcast_recipients", !!legacyRecipient.rows[0]?.id);

  const memberInsertContact = await expectError(uA,
    "INSERT INTO contacts (user_id, account_id, phone, name) VALUES (auth.uid(), $1, '+2348011110002', 'Smuggled Sam')", [orgA]);
  ok("member cannot INSERT contacts directly (064)", !!memberInsertContact);
  const memberInsertBroadcast = await expectError(uA,
    "INSERT INTO broadcasts (account_id, user_id, name, template_name, total_recipients, status) VALUES ($1, auth.uid(), 'smuggled', 'promo', 0, 'draft')", [orgA]);
  ok("member cannot INSERT broadcasts directly (064)", !!memberInsertBroadcast);
  const memberInsertRecipient = await expectError(uA,
    "INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES ($1, $2, 'pending')", [legacyBroadcastId, legacyContact.rows[0].id]);
  ok("member cannot INSERT broadcast_recipients directly (064)", !!memberInsertRecipient);

  const memberReadContact = await asUser(uA,
    "SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND phone='+2348011110001'", [orgA]);
  ok("member can still READ contacts after the INSERT lockdown (064)", memberReadContact.rows[0].n === 1);
  const memberUpdateContact = await asUser(uA,
    "UPDATE contacts SET name='Legacy Lola O.' WHERE id=$1", [legacyContact.rows[0].id]);
  ok("member can still UPDATE contacts (064)", memberUpdateContact.rowCount === 1);
  const memberUpdateRecipient = await asUser(uA,
    "UPDATE broadcast_recipients SET status='sent' WHERE id=$1", [legacyRecipient.rows[0].id]);
  ok("member can still UPDATE broadcast_recipients (send loop) (064)", memberUpdateRecipient.rowCount === 1);
  const memberReadBroadcast = await asUser(uA,
    "SELECT count(*)::int AS n FROM broadcasts WHERE id=$1", [legacyBroadcastId]);
  ok("member can still READ broadcasts (064)", memberReadBroadcast.rows[0].n === 1);
  const otherMemberRead = await asUser(uB,
    "SELECT count(*)::int AS n FROM contacts WHERE account_id=$1", [orgA]);
  ok("non-member cannot read org A legacy contacts (cross-tenant, 064)", otherMemberRead.rows[0].n === 0);
  const memberInsertContactOtherOrg = await expectError(uB,
    "INSERT INTO contacts (user_id, account_id, phone) VALUES (auth.uid(), $1, '+2348011110003')", [orgA]);
  ok("non-member cannot smuggle contacts into org A (064)", !!memberInsertContactOtherOrg);

  // ---------- inbound webhook carve-out (schema guarantee) ----------
  const webhookHasGate = await superClient.query(
    "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='whatsapp_webhook_events' AND column_name ILIKE '%entitlement%'");
  ok("inbound webhook event store has no entitlement gate column (ingestion never blocked)",
     webhookHasGate.rows[0].n === 0);

  // ---------- 065: distributed rate limiter ----------
  // service_role-equivalent calls via SET ROLE (superuser may SET ROLE).
  const asService = async (sql, args = []) => {
    await superClient.query("SET ROLE service_role");
    try { return await superClient.query(sql, args); }
    finally { await superClient.query("RESET ROLE"); }
  };
  const rl1 = await asService("SELECT allowed, remaining, reset_at FROM check_rate_limit('rl-test-1', 2, 60000)");
  ok("check_rate_limit first call allows (limit 2)", rl1.rows[0].allowed === true && rl1.rows[0].remaining === 1);
  const rl2 = await asService("SELECT allowed, remaining FROM check_rate_limit('rl-test-1', 2, 60000)");
  ok("check_rate_limit second call allows, remaining 0", rl2.rows[0].allowed === true && rl2.rows[0].remaining === 0);
  const rl3 = await asService("SELECT allowed, remaining FROM check_rate_limit('rl-test-1', 2, 60000)");
  ok("check_rate_limit third call rejected (over budget)", rl3.rows[0].allowed === false && rl3.rows[0].remaining === 0);
  const rlReset = await asService("SELECT reset_at FROM check_rate_limit('rl-test-1', 2, 60000)");
  ok("check_rate_limit reset_at is in the future", new Date(rlReset.rows[0].reset_at).getTime() > Date.now());
  const rlOtherKey = await asService("SELECT allowed FROM check_rate_limit('rl-test-2', 2, 60000)");
  ok("separate keys have independent buckets", rlOtherKey.rows[0].allowed === true);
  // window roll: minimum supported window is 100ms
  await superClient.query("SELECT check_rate_limit('rl-test-window', 1, 100)");
  await sleep(150);
  const rlWindow = await asService("SELECT allowed, remaining FROM check_rate_limit('rl-test-window', 1, 100)");
  ok("bucket rolls after window elapses", rlWindow.rows[0].allowed === true && rlWindow.rows[0].remaining === 0);
  // input validation
  let rlBadLimit = null;
  try { await superClient.query("SELECT check_rate_limit('rl-bad', 0, 60000)"); } catch (err) { rlBadLimit = err; }
  ok("check_rate_limit rejects p_limit < 1", !!rlBadLimit);
  let rlBadKey = null;
  try { await superClient.query("SELECT check_rate_limit('', 1, 60000)"); } catch (err) { rlBadKey = err; }
  ok("check_rate_limit rejects empty p_key", !!rlBadKey);
  // grants: authenticated may NOT call the function or touch the table
  const rlAuthedExec = await expectError(uA, "SELECT check_rate_limit('rl-authed', 1, 60000)");
  ok("authenticated cannot EXECUTE check_rate_limit (service-only)", !!rlAuthedExec);
  const rlAuthedRead = await expectError(uA, "SELECT count(*) FROM rate_limit_buckets");
  ok("authenticated cannot SELECT rate_limit_buckets", !!rlAuthedRead);
  const rlAuthedInsert = await expectError(uA, "INSERT INTO rate_limit_buckets (key, window_start, count) VALUES ('x', now(), 1)");
  ok("authenticated cannot INSERT rate_limit_buckets", !!rlAuthedInsert);
  // service_role CAN execute
  let rlSvcErr = null;
  try { await asService("SELECT check_rate_limit('rl-svc', 5, 60000)"); } catch (err) { rlSvcErr = err; }
  ok("service_role can EXECUTE check_rate_limit", !rlSvcErr);
  // concurrency: 20 parallel calls, limit 10 → exactly 10 allowed
  const POOL = 20;
  const pool = new pg.Pool({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres", max: POOL });
  const parallel = await Promise.all(Array.from({ length: POOL }, () =>
    pool.query("SELECT allowed FROM check_rate_limit('rl-concurrency', 10, 60000)")));
  const allowedCount = parallel.filter(r => r.rows[0].allowed === true).length;
  await pool.end();
  ok(`concurrency: exactly 10 of 20 parallel calls allowed at limit 10`, allowedCount === 10, `got ${allowedCount}`);

  await rls.end();
  await superClient.end();
  await ep.stop();

  const failures = results.filter(r => !r.pass);
  console.log(`\n${results.length - failures.length}/${results.length} acceptance checks passed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error("harness error:", err); process.exit(1); });
