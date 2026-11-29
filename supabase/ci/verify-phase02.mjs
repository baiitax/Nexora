// ============================================================
// NEXORA Phase 02 — multi-connection WhatsApp acceptance.
//
// Applies all migrations EXCEPT 062 to a scratch embedded
// PostgreSQL, seeds a legacy whatsapp_config + conversation +
// message, then applies 062 and exercises the new multi-connection
// semantics: the additive mirror, id-preserving backfill, RLS
// projections, webhook-event idempotency, and audit events.
//
// Requires: npm install -D embedded-postgres pg   (not shipped)
// ============================================================

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const MIGRATIONS_DIR = process.env.PHASE02_MIGRATIONS_DIR ?? new URL("../migrations", import.meta.url).pathname;
const DATA_DIR = process.env.PHASE02_DATA_DIR ?? new URL("./.phase02-pg-data-" + process.pid, import.meta.url).pathname;
const PORT = Number(process.env.PHASE02_PORT ?? 56000 + (process.pid % 400));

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

  const pre = files.filter((f) => !f.startsWith("062_"));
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
  ok("all pre-062 migrations apply cleanly (excluding pgvector shim)", failed.length === 0, failed.map(f => f.file).join(","));

  await superClient.query(`
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
  `);

  // ---------- Seed legacy state: users A, B + legacy config/conv/msg ----------
  await superClient.query(
    "INSERT INTO auth.users (email, raw_user_meta_data) VALUES ($1, $2), ($3, $4)",
    ["amina@example.com", JSON.stringify({ full_name: "Amina" }),
     "bilal@example.com", JSON.stringify({ full_name: "Bilal" })],
  );
  const uA = (await superClient.query("SELECT id FROM auth.users WHERE email='amina@example.com'")).rows[0].id;
  const uB = (await superClient.query("SELECT id FROM auth.users WHERE email='bilal@example.com'")).rows[0].id;
  const orgA = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uA])).rows[0].account_id;
  const orgB = (await superClient.query("SELECT account_id FROM account_memberships WHERE user_id=$1 AND status='active'", [uB])).rows[0].account_id;

  await superClient.query(
    `INSERT INTO whatsapp_config
       (user_id, account_id, phone_number_id, waba_id, access_token, verify_token, status,
        connected_at, registered_at, subscribed_apps_at, mirror_inbound_media)
     VALUES ($1, $2, 'pn-legacy-1', 'waba-legacy-1', 'ciphertext-access', 'ciphertext-verify',
             'connected', now(), now(), now(), TRUE)`,
    [uA, orgA],
  );
  const contactId = (await superClient.query(
    "INSERT INTO contacts (user_id, account_id, phone, name) VALUES ($1, $2, '+2348000000001', 'Ada') RETURNING id",
    [uA, orgA])).rows[0].id;
  const convId = (await superClient.query(
    "INSERT INTO conversations (user_id, account_id, contact_id, status) VALUES ($1, $2, $3, 'open') RETURNING id",
    [uA, orgA, contactId])).rows[0].id;
  const msgId = (await superClient.query(
    "INSERT INTO messages (conversation_id, sender_type, content_type, content_text, status, message_id) VALUES ($1, 'customer', 'text', 'hi', 'sent', 'wamid.legacy.1') RETURNING id",
    [convId])).rows[0].id;

  // ---------- Apply 062 ----------
  let m062 = null;
  try { await applyFile("062_whatsapp_connections.sql"); }
  catch (err) { m062 = err; console.error("MIGRATION FAIL 062:", err.message); }
  ok("062 applies cleanly", !m062, m062?.message ?? "");

  // ---------- Mirror + backfill ----------
  const conn = (await superClient.query(
    "SELECT * FROM whatsapp_connections WHERE phone_number_id = 'pn-legacy-1'")).rows[0];
  ok("legacy whatsapp_config mirrored into whatsapp_connections", !!conn);
  ok("mirror preserves encrypted ciphertexts verbatim",
     conn?.access_token_encrypted === 'ciphertext-access' && conn?.verify_token_encrypted === 'ciphertext-verify');
  ok("mirror maps status connected → active", conn?.status === 'active');
  ok("mirror keeps tenancy (account_id) and audit user_id",
     conn?.account_id === orgA && conn?.user_id === uA);

  const conv = (await superClient.query("SELECT id, connection_id FROM conversations WHERE id=$1", [convId])).rows[0];
  ok("conversation backfilled with connection_id and PRESERVED id",
     conv?.id === convId && conv?.connection_id === conn?.id);
  const msg = (await superClient.query("SELECT id, connection_id FROM messages WHERE id=$1", [msgId])).rows[0];
  ok("message backfilled via conversation, id preserved",
     msg?.id === msgId && msg?.connection_id === conn?.id);

  const migEvents = (await superClient.query(
    "SELECT count(*)::int AS n FROM whatsapp_connection_events WHERE connection_id=$1 AND event_type='migrated_from_config'", [conn.id])).rows[0].n;
  ok("migration writes 'migrated_from_config' audit event", migEvents === 1);

  // ---------- Idempotency of the backfill ----------
  // (Simulate re-run of just the mirror INSERT by re-applying is not
  //  possible; check the ON CONFLICT semantics via a duplicate probe.)
  let dupErr = null;
  try {
    await superClient.query(
      "INSERT INTO whatsapp_connections (account_id, label, waba_id, phone_number_id, access_token_encrypted) VALUES ($1, 'dup', 'waba-x', 'pn-legacy-1', 'x')", [orgA]);
  } catch (err) { dupErr = err; }
  ok("phone_number_id is globally unique across connections", !!dupErr && /duplicate|unique/i.test(dupErr.message));

  // ---------- RLS projections (as role authenticated) ----------
  const rls = new pg.Client({ host: "127.0.0.1", port: PORT, user: "postgres", password: "postgres", database: "postgres" });
  await rls.connect();
  const asUser = async (userId, sql, args = []) => {
    await rls.query("SET ROLE authenticated");
    await rls.query("SELECT set_config('nexora.test_uid', $1, false)", [userId]);
    try { return await rls.query(sql, args); } finally { await rls.query("RESET ROLE"); }
  };

  const safeViewA = await asUser(uA, "SELECT id, label, phone_number_id FROM whatsapp_connections_safe");
  ok("member can read non-secret projection of OWN org's connections",
     safeViewA.rows.some(r => r.id === conn.id));
  const safeViewB = await asUser(uB, "SELECT id FROM whatsapp_connections_safe WHERE id=$1", [conn.id]);
  ok("non-member sees NOTHING through the safe projection (cross-tenant isolation)",
     safeViewB.rows.length === 0);
  const baseTableB = await asUser(uB, "SELECT id FROM whatsapp_connections WHERE id=$1", [conn.id]);
  ok("non-member cannot read base table (admin-only) either", baseTableB.rows.length === 0);

  // Safe view must NOT expose any ciphertext column.
  const safeCols = (await superClient.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='whatsapp_connections_safe'")).rows.map(r => r.column_name);
  ok("safe projection exposes NO encrypted credential columns",
     !safeCols.some(c => /secret|token/.test(c) && c !== "token_version" && c !== "token_expires_at"),
     safeCols.join(","));

  // ---------- webhook_events idempotency + RLS ----------
  await superClient.query(
    "INSERT INTO whatsapp_webhook_events (account_id, connection_id, dedupe_key, event_type, phone_number_id, payload) VALUES ($1, $2, 'msg:wamid.1', 'message', 'pn-legacy-1', '{\"x\":1}'::jsonb)",
    [orgA, conn.id]);
  let dupe = null;
  try {
    await superClient.query(
      "INSERT INTO whatsapp_webhook_events (account_id, connection_id, dedupe_key, event_type, phone_number_id, payload) VALUES ($1, $2, 'msg:wamid.1', 'message', 'pn-legacy-1', '{\"x\":1}'::jsonb)",
      [orgA, conn.id]);
  } catch (err) { dupe = err; }
  ok("duplicate delivery collapses on dedupe_key (unique index enforced)", !!dupe && /duplicate|unique/i.test(dupe.message));

  const admSees = await asUser(uA, "SELECT dedupe_key FROM whatsapp_webhook_events");
  ok("org admin can read webhook events (diagnostics)", admSees.rows.length === 1);
  const outSees = await asUser(uB, "SELECT dedupe_key FROM whatsapp_webhook_events");
  ok("non-member cannot read webhook events", outSees.rows.length === 0);

  // ---------- health table ----------
  await superClient.query(
    "INSERT INTO whatsapp_connection_health (connection_id, account_id, state, checked_at) VALUES ($1, $2, 'healthy', now())",
    [conn.id, orgA]);
  const healthB = await asUser(uB, "SELECT state FROM whatsapp_connection_health WHERE connection_id=$1", [conn.id]);
  ok("connection health is not visible cross-tenant", healthB.rows.length === 0);
  const healthA = await asUser(uA, "SELECT state FROM whatsapp_connection_health WHERE connection_id=$1", [conn.id]);
  ok("org member can read connection health", healthA.rows[0]?.state === 'healthy');

  // ---------- connection_events RLS ----------
  const evB = await asUser(uB, "SELECT id FROM whatsapp_connection_events WHERE connection_id=$1", [conn.id]);
  ok("connection events not visible cross-tenant", evB.rows.length === 0);

  // ---------- whatsapp_config preserved ----------
  const legacy = (await superClient.query("SELECT count(*)::int AS n FROM whatsapp_config")).rows[0].n;
  ok("whatsapp_config row is preserved (additive migration)", legacy === 1);

  await rls.end();
  await superClient.end();
  await ep.stop();

  const failures = results.filter(r => !r.pass);
  console.log(`\n${results.length - failures.length}/${results.length} acceptance checks passed`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error("harness error:", err); process.exit(1); });
