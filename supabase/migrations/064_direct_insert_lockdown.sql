-- ============================================================
-- 064_direct_insert_lockdown.sql
--
-- Phase 03 remediation (exit-gate item L1, "client-side contacts &
-- broadcast INSERTION entitlement bypass"): application code used to
-- INSERT into `contacts`, `broadcasts` and `broadcast_recipients`
-- directly from the browser. The entitlement pre-flights in the UI
-- were advisory; a member with a modified client (or any REST
-- client) could create unlimited contacts and broadcast campaigns
-- regardless of plan.
--
-- Every legitimate creation path now flows through a server-side,
-- entitlement-guarded route running with the SERVICE ROLE, which
-- bypasses RLS entirely:
--
--   contacts             ← POST /api/contacts            (capacity: contacts.max)
--   contacts (bulk)      ← POST /api/contacts/import     (capacity, one decision per file)
--   broadcasts / drafts  ← POST /api/broadcasts/drafts   (no entitlement unit; not a campaign)
--   broadcasts (campaign)← POST /api/broadcasts/campaigns (broadcasts.monthly + messages.outbound.monthly)
--   broadcast + recipients (atomic)
--                        ← create_broadcast_with_recipients RPC (service_role only, 037/049)
--   v1 public API        ← POST /api/v1/broadcasts       (same gates, api.access scope)
--   inbound WhatsApp     ← webhook-processor (service role, NEVER gated)
--
-- This migration removes the now-dead direct INSERT grants for the
-- `authenticated` role by replacing the permissive INSERT policies
-- with nothing (RLS default-deny). SELECT/UPDATE/DELETE policies are
-- untouched, so the dashboard's send loop (which UPDATEs recipient
-- rows to stamp per-recipient status) and all read paths keep
-- working exactly as before.
--
-- Enforcement posture after this migration, per table:
--   contacts               SELECT/UPDATE/DELETE: account members (unchanged) · INSERT: service role only
--   broadcasts             SELECT/UPDATE/DELETE: account members (unchanged) · INSERT: service role only
--   broadcast_recipients   SELECT/UPDATE/DELETE: account members (unchanged semantics) · INSERT: service role only
--
-- Default-deny note: organizations without a resolvable entitlement
-- (no in-flight subscription AND no active override) are refused by
-- the server-side gates with 403 entitlement_exceeded — the same
-- default-deny the TypeScript resolver applies to every other gated
-- action. No organization gains access through this migration;
-- existing orgs are expected to receive scoped, audited transition
-- entitlements (entitlement_overrides, with expiry) as a separate,
-- approved step — not here.
--
-- Idempotent — safe to re-run.
-- ============================================================

BEGIN;

-- ---- contacts: INSERT moves server-side -------------------
DROP POLICY IF EXISTS contacts_insert ON public.contacts;
-- (contacts_select / contacts_update / contacts_delete unchanged)

-- ---- broadcasts: INSERT moves server-side -----------------
DROP POLICY IF EXISTS broadcasts_insert ON public.broadcasts;
-- (broadcasts_select / broadcasts_update / broadcasts_delete unchanged)

-- ---- broadcast_recipients: split the FOR ALL policy -------
-- The old policy was FOR ALL (SELECT + INSERT + UPDATE + DELETE).
-- SELECT keeps its own policy; we re-create UPDATE and DELETE
-- explicitly and drop INSERT.
DROP POLICY IF EXISTS broadcast_recipients_modify ON public.broadcast_recipients;

CREATE POLICY broadcast_recipients_update ON public.broadcast_recipients
FOR UPDATE USING (
  EXISTS (
    SELECT 1 FROM broadcasts b
    WHERE b.id = broadcast_recipients.broadcast_id
      AND is_account_member(b.account_id, 'agent')
  )
);

CREATE POLICY broadcast_recipients_delete ON public.broadcast_recipients
FOR DELETE USING (
  EXISTS (
    SELECT 1 FROM broadcasts b
    WHERE b.id = broadcast_recipients.broadcast_id
      AND is_account_member(b.account_id, 'agent')
  )
);
-- (broadcast_recipients_select unchanged)

COMMIT;
