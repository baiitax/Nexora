-- ============================================================
-- 062_whatsapp_connections.sql — Multi-connection WhatsApp
--                                (NEXORA Phase 02)
--
-- Replaces the one-number-per-account `whatsapp_config` model with
-- a first-class `whatsapp_connections` model:
--
--   whatsapp_connections        — one row per (WABA, phone number);
--                                 an org may own any number of them.
--   whatsapp_connection_events  — append-only lifecycle / audit log.
--   whatsapp_webhook_events     — durable inbound/-status event store;
--                                 written BEFORE the webhook is acked.
--   whatsapp_connection_health  — latest diagnostics per connection.
--
-- BACKWARDS COMPATIBILITY
--   `whatsapp_config` is left completely in place (Phase 02 ships
--   additive-only; the legacy table is retired in a later migration
--   once every code path reads connections and production has
--   reconciled). Every existing `whatsapp_config` row is mirrored
--   into `whatsapp_connections` (idempotently), and
--   `conversations.connection_id` / `messages.connection_id` are
--   backfilled from that mirror — conversation and message ids are
--   preserved.
--
-- SECURITY
--   - RLS everywhere. Connection secrets (`access_token_encrypted`,
--     `verify_token_encrypted`, `app_secret_encrypted`) are app-layer
--     AES-256-GCM ciphertexts (same ENCRYPTION_KEY as whatsapp_config)
--     and are NEVER selectable by clients: the connections SELECT
--     policy exposes non-secret columns only via a dedicated view
--     (`whatsapp_connections_safe`); the base table is admin-select.
--     Writes go through the service role (API routes) only — there
--     are deliberately no INSERT/UPDATE/DELETE policies for
--     `authenticated`.
--   - webhook_events / connection_events payloads may contain message
--     content: SELECT is restricted to org admins.
--
-- DEPLOY ORDER
--   Run this migration FIRST, deploy the app second. The app keeps a
--   legacy read-path fallback to whatsapp_config so the window is
--   safe in either order.
--
-- ROLLBACK
--   Dropping the new tables and the two connection_id columns fully
--   restores the previous behaviour (nothing referenced them before
--   this migration).
-- ============================================================

-- ============================================================
-- 1. CONNECTIONS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_connections (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id             UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- Operator-facing name, e.g. "Sales line", "Support ES".
  label                  TEXT NOT NULL DEFAULT 'WhatsApp',

  -- Meta identity. meta_app_id / app_secret_encrypted let a
  -- connection live under its own Meta App (per-connection
  -- credentials); both optional — NULL means "the deployment-level
  -- META_APP_ID / META_APP_SECRET apply".
  meta_app_id            TEXT,
  app_secret_encrypted   TEXT,

  waba_id                TEXT NOT NULL,
  phone_number_id        TEXT NOT NULL,
  display_phone_number   TEXT,
  verified_name          TEXT,

  -- Credentials, AES-256-GCM application-layer ciphertext. Never
  -- returned to clients (see whatsapp_connections_safe view).
  access_token_encrypted TEXT NOT NULL,
  verify_token_encrypted TEXT,

  -- Lifecycle (Phase 02 state machine):
  --   draft → connecting → pending → active → degraded
  --     → reauthorization_required → disconnected → failed
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN (
                           'draft', 'connecting', 'pending', 'active',
                           'degraded', 'reauthorization_required',
                           'disconnected', 'failed'
                         )),

  registered_at          TIMESTAMPTZ,
  subscribed_apps_at     TIMESTAMPTZ,
  -- When the access token is known/stored to expire (system-user
  -- tokens may carry an expiry Meta reports); NULL = no known expiry.
  token_expires_at       TIMESTAMPTZ,
  -- Bumped on every token rotation; lets us detect stale workers.
  token_version          INTEGER NOT NULL DEFAULT 1,
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,

  mirror_inbound_media   BOOLEAN NOT NULL DEFAULT TRUE,

  -- Audit: the admin who created / last rotated the row.
  user_id                UUID REFERENCES auth.users(id) ON DELETE SET NULL,

  last_error             TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One phone number lives under exactly one WABA; one org per number.
-- (Mirrors the intent of 013's global uniqueness on
-- whatsapp_config.phone_number_id — the number is the global routing
-- key Meta puts in every delivery.)
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_connections_phone_number
  ON public.whatsapp_connections (phone_number_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_connections_waba_phone
  ON public.whatsapp_connections (waba_id, phone_number_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_connections_account
  ON public.whatsapp_connections (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_connections;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.whatsapp_connections
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE public.whatsapp_connections ENABLE ROW LEVEL SECURITY;

-- Base table: org admins only. The non-secret projection below is what
-- regular members may read.
DROP POLICY IF EXISTS whatsapp_connections_admin_select ON public.whatsapp_connections;
CREATE POLICY whatsapp_connections_admin_select ON public.whatsapp_connections
  FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'admin'));
-- Deliberately NO insert/update/delete policies: mutations go through
-- the service-role API routes, which enforce roles explicitly.
GRANT SELECT ON public.whatsapp_connections TO authenticated;

-- Non-secret projection safe for any org member (inbox channel filter,
-- settings list). Exposes identity + lifecycle only — no ciphertext.
CREATE OR REPLACE VIEW public.whatsapp_connections_safe
WITH (security_invoker = false) AS
SELECT
  c.id,
  c.account_id,
  c.label,
  c.meta_app_id,
  c.waba_id,
  c.phone_number_id,
  c.display_phone_number,
  c.verified_name,
  c.status,
  c.registered_at,
  c.subscribed_apps_at,
  c.token_expires_at,
  c.token_version,
  c.consecutive_failures,
  c.mirror_inbound_media,
  c.created_at,
  c.updated_at
FROM public.whatsapp_connections c
WHERE is_account_member(c.account_id);
GRANT SELECT ON public.whatsapp_connections_safe TO authenticated;

-- ============================================================
-- 2. CONNECTION EVENTS (append-only lifecycle / audit)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_connection_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id  UUID NOT NULL REFERENCES public.whatsapp_connections(id) ON DELETE CASCADE,
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  event_type     TEXT NOT NULL,          -- e.g. 'status_change', 'token_rotated', 'registered', 'health_check', 'error'
  from_status    TEXT,
  to_status      TEXT,
  actor_user_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_connection_events_connection
  ON public.whatsapp_connection_events (connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_connection_events_account
  ON public.whatsapp_connection_events (account_id, created_at DESC);

ALTER TABLE public.whatsapp_connection_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS whatsapp_connection_events_admin_select ON public.whatsapp_connection_events;
CREATE POLICY whatsapp_connection_events_admin_select ON public.whatsapp_connection_events
  FOR SELECT TO authenticated
  USING (is_account_member(account_id, 'admin'));
GRANT SELECT ON public.whatsapp_connection_events TO authenticated;

-- ============================================================
-- 3. WEBHOOK EVENTS (durable, written before ack)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_webhook_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID REFERENCES public.accounts(id) ON DELETE SET NULL,
  connection_id     UUID REFERENCES public.whatsapp_connections(id) ON DELETE SET NULL,
  -- Idempotency key, computed by the gateway:
  --   message:  'msg:<wamid>'
  --   status:   'status:<wamid>:<status>:<meta_timestamp>'
  --   template: 'tpl:<field>:<hash>'
  --   other:    'evt:<sha256(raw payload)>'
  dedupe_key        TEXT NOT NULL,
  event_type        TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (event_type IN ('message', 'status', 'template', 'unknown')),
  phone_number_id   TEXT,
  payload           JSONB NOT NULL,
  -- We only persist after signature verification; the column exists so
  -- replays and audits can tell "verified then failed" from "unsigned".
  signature_valid   BOOLEAN NOT NULL DEFAULT TRUE,
  processing_status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (processing_status IN ('pending', 'processing', 'processed', 'failed', 'dead')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  max_attempts      INTEGER NOT NULL DEFAULT 5,
  last_error        TEXT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at      TIMESTAMPTZ
);
-- The idempotency guarantee: the same Meta delivery persisted twice
-- collapses to one row (INSERT ... ON CONFLICT DO NOTHING).
CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_events_dedupe
  ON public.whatsapp_webhook_events (dedupe_key);
CREATE INDEX IF NOT EXISTS idx_webhook_events_connection
  ON public.whatsapp_webhook_events (connection_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_events_account
  ON public.whatsapp_webhook_events (account_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_events_retryable
  ON public.whatsapp_webhook_events (received_at)
  WHERE processing_status IN ('pending', 'failed');

ALTER TABLE public.whatsapp_webhook_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS whatsapp_webhook_events_admin_select ON public.whatsapp_webhook_events;
CREATE POLICY whatsapp_webhook_events_admin_select ON public.whatsapp_webhook_events
  FOR SELECT TO authenticated
  USING (account_id IS NOT NULL AND is_account_member(account_id, 'admin'));
GRANT SELECT ON public.whatsapp_webhook_events TO authenticated;

-- ============================================================
-- 4. CONNECTION HEALTH (latest diagnostics snapshot)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_connection_health (
  connection_id         UUID PRIMARY KEY REFERENCES public.whatsapp_connections(id) ON DELETE CASCADE,
  account_id            UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- healthy | degraded | reauthorization_required | disconnected | failed | unknown
  state                 TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (state IN ('healthy', 'degraded', 'reauthorization_required', 'disconnected', 'failed', 'unknown')),
  checked_at            TIMESTAMPTZ,
  latency_ms            INTEGER,
  display_phone_number  TEXT,
  quality_rating        TEXT,
  messaging_limit       TEXT,
  waba_subscribed       BOOLEAN,
  locally_registered    BOOLEAN,
  last_error            TEXT
);
ALTER TABLE public.whatsapp_connection_health ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS whatsapp_connection_health_select ON public.whatsapp_connection_health;
CREATE POLICY whatsapp_connection_health_select ON public.whatsapp_connection_health
  FOR SELECT TO authenticated
  USING (is_account_member(account_id));
GRANT SELECT ON public.whatsapp_connection_health TO authenticated;

-- ============================================================
-- 5. conversation / message connection reference
-- ============================================================
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS connection_id UUID
  REFERENCES public.whatsapp_connections(id) ON DELETE SET NULL;
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS connection_id UUID
  REFERENCES public.whatsapp_connections(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_connection
  ON public.conversations (connection_id) WHERE connection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_connection
  ON public.messages (connection_id) WHERE connection_id IS NOT NULL;

-- ============================================================
-- 6. BACKFILL from whatsapp_config (idempotent)
-- ============================================================
-- Mirror every legacy config row into a connection, preserving the
-- encrypted ciphertexts verbatim (same ENCRYPTION_KEY) and mapping
-- status: connected → active, anything else → disconnected.
INSERT INTO public.whatsapp_connections (
  account_id, label, waba_id, phone_number_id,
  access_token_encrypted, verify_token_encrypted,
  status, registered_at, subscribed_apps_at, mirror_inbound_media,
  user_id, created_at, updated_at
)
SELECT
  cfg.account_id,
  'WhatsApp',
  COALESCE(cfg.waba_id, ''),
  cfg.phone_number_id,
  cfg.access_token,
  cfg.verify_token,
  CASE WHEN cfg.status = 'connected' THEN 'active' ELSE 'disconnected' END,
  cfg.registered_at,
  cfg.subscribed_apps_at,
  COALESCE(cfg.mirror_inbound_media, TRUE),
  cfg.user_id,
  cfg.created_at,
  cfg.updated_at
FROM public.whatsapp_config cfg
WHERE cfg.phone_number_id IS NOT NULL
ON CONFLICT (phone_number_id) DO NOTHING;

-- Backfill conversation connection reference (ids preserved).
UPDATE public.conversations c
SET connection_id = conn.id
FROM public.whatsapp_connections conn
JOIN public.whatsapp_config cfg
  ON cfg.phone_number_id = conn.phone_number_id
WHERE c.account_id = cfg.account_id
  AND c.connection_id IS NULL;

-- Messages: via their conversation (messages carry no account_id).
UPDATE public.messages m
SET connection_id = c.connection_id
FROM public.conversations c
WHERE m.conversation_id = c.id
  AND c.connection_id IS NOT NULL
  AND m.connection_id IS NULL;

-- Record the mirror as lifecycle events so the audit trail explains
-- where legacy connections came from.
INSERT INTO public.whatsapp_connection_events
  (connection_id, account_id, event_type, to_status, metadata)
SELECT
  conn.id,
  conn.account_id,
  'migrated_from_config',
  conn.status,
  jsonb_build_object('source', 'whatsapp_config')
FROM public.whatsapp_connections conn
WHERE NOT EXISTS (
  SELECT 1 FROM public.whatsapp_connection_events e
  WHERE e.connection_id = conn.id AND e.event_type = 'migrated_from_config'
);

-- whatsapp_config stays in place. Do NOT drop it here; retirement is a
-- separate, explicitly-approved migration after production reconciliation.
COMMENT ON TABLE public.whatsapp_config IS
  'DEPRECATED (Phase 02): superseded by whatsapp_connections. Kept read-compatible until reconciliation is approved; do not add new consumers.';
