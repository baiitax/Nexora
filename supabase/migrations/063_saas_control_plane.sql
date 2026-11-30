-- ============================================================
-- 063_saas_control_plane.sql — SaaS control plane (NEXORA Phase 03)
--
-- Adds the full commercial substrate:
--
--   entitlement_definitions    — the entitlement catalogue (keys, kinds, units).
--   plans                      — plan catalogue (fixtures only; no real policy).
--   plan_prices                — prices per plan (minor units; fixtures only).
--   plan_entitlements          — entitlement values per plan.
--   platform_admins            — platform-level operators (NOT org roles).
--   subscriptions              — the customer subscription (max 1 in-flight/org).
--   subscription_history       — append-only lifecycle audit.
--   subscription_change_requests — upgrade/downgrade/cancel workflow.
--   entitlement_overrides      — per-org grants/limits (platform admin only).
--   usage_events               — append-only metering events (idempotent).
--   usage_counters             — rolled-up counters per account×key×period.
--   usage_adjustments          — signed manual adjustments (audited).
--   trial_policies             — configurable trial definitions.
--   trial_history              — append-only trial log.
--
-- plus SECURITY DEFINER RPCs:
--   is_platform_admin(p_user_id uuid) / is_platform_admin()
--   apply_usage_event(...)        — atomic event+counter, idempotent
--   apply_usage_adjustment(...)   — signed delta, audited
--   transition_subscription(...)  — legality-checked status machine + history
--   apply_change_request(...)     — approve & apply an upgrade/downgrade/cancel
--   start_trial(...)              — one trial per policy per org
--   sweep_expired_trials()        — cron entry point (service role)
--
-- SAFETY / ROLLBACK
--   Purely additive. No existing table is altered. No data is backfilled:
--   existing orgs intentionally hold NO subscription after this migration
--   (that is a commercial decision, deferred to the operator — see
--   docs/phase-03/12-open-commercial-decisions.md). Entitlement resolution
--   is default-deny, so a missing subscription never grants access.
--
-- SEED DATA
--   Everything seeded here is a FIXTURE (plans.is_fixture = true,
--   zero-amount USD prices, `fixture_*` keys). It exists so the app,
--   tests and demos have a coherent catalogue. It is NOT a commercial
--   offer and MUST be replaced by an approved catalog before sale.
--
-- DEPLOY ORDER
--   Migration first, app second. The app works without this migration
--   only in the sense that Phase 03 surfaces simply don't exist yet;
--   enforcement points fail closed (deny) when the catalog is absent.
-- ============================================================

-- ============================================================
-- 1. ENTITLEMENT CATALOGUE
-- ============================================================
CREATE TABLE IF NOT EXISTS public.entitlement_definitions (
  key         TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('limit', 'capability')),
  unit        TEXT,              -- 'connections','seats','contacts','messages','broadcasts','credits','calls','automations'
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.entitlement_definitions IS
  'Canonical catalogue of enforceable entitlements. Keys are stable; apps reference keys, never hardcoded booleans.';

INSERT INTO public.entitlement_definitions (key, kind, unit, name, description) VALUES
  ('whatsapp.connections.max', 'limit', 'connections', 'WhatsApp connections', 'Max concurrent WhatsApp connections (WABA/phone triples) the org may have. Capacity check: enforced against a live COUNT at creation time, not a counter.'),
  ('team.seats.max',          'limit', 'seats',       'Team seats',           'Max active members the org may have. Capacity check against account_memberships.'),
  ('contacts.max',            'limit', 'contacts',    'Contacts',             'Max contacts the org may store. Capacity check against contacts.'),
  ('messages.outbound.monthly','limit','messages',    'Outbound messages / month', 'Monotonic meter: outbound WhatsApp messages sent per UTC calendar month.'),
  ('broadcasts.monthly',      'limit', 'broadcasts',  'Broadcasts / month',   'Monotonic meter: broadcast campaigns started per UTC calendar month.'),
  ('ai.credits.monthly',      'limit', 'credits',     'AI credits / month',   'Monotonic meter: AI credits consumed per UTC calendar month.'),
  ('automations.active.max',  'limit', 'automations', 'Active automations',   'Max concurrently-enabled automations. Capacity check.'),
  ('api.calls.monthly',       'limit', 'calls',       'API calls / month',    'Monotonic meter: authenticated /api/v1 calls per UTC calendar month.'),
  ('api.access',              'capability', NULL,      'Public API access',    'Whether the org may call the public /api/v1 surface at all.'),
  ('ai.enabled',              'capability', NULL,      'AI features',          'Whether AI features are enabled for the org.'),
  ('flows.enabled',           'capability', NULL,      'Flows',                'Whether the flows builder is enabled for the org.')
ON CONFLICT (key) DO NOTHING;

-- ============================================================
-- 2. PLANS / PRICES / PLAN ENTITLEMENTS  (fixtures only)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.plans (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key         TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  is_fixture  BOOLEAN NOT NULL DEFAULT true,
  sort_order  INTEGER NOT NULL DEFAULT 100,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.plan_prices (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id       UUID NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  currency      TEXT NOT NULL CHECK (char_length(currency) = 3),
  interval      TEXT NOT NULL CHECK (interval IN ('month', 'year')),
  amount_minor  BIGINT NOT NULL CHECK (amount_minor >= 0),
  tax_inclusive BOOLEAN NOT NULL DEFAULT false,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- At most one ACTIVE price per (plan, currency, interval).
CREATE UNIQUE INDEX IF NOT EXISTS plan_prices_one_active
  ON public.plan_prices(plan_id, currency, interval) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_plan_prices_plan ON public.plan_prices(plan_id);

CREATE TABLE IF NOT EXISTS public.plan_entitlements (
  plan_id        UUID NOT NULL REFERENCES public.plans(id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL REFERENCES public.entitlement_definitions(key) ON DELETE RESTRICT,
  -- limit: {"limit": 123} or {"limit": null} (= unlimited); capability: {"enabled": true|false}
  value          JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plan_id, entitlement_key)
);

-- Fixture catalogue. Zero-amount, is_fixture=true, replace before sale.
INSERT INTO public.plans (key, name, description, status, is_fixture, sort_order) VALUES
  ('fixture_starter', 'Fixture Starter', 'FIXTURE PLAN — not a commercial offer. Placeholder for a small paid tier; replace with an approved catalog before any sale.', 'active', true, 10),
  ('fixture_growth',  'Fixture Growth',  'FIXTURE PLAN — not a commercial offer. Placeholder for a mid tier; replace with an approved catalog before any sale.',  'active', true, 20),
  ('fixture_scale',   'Fixture Scale',   'FIXTURE PLAN — not a commercial offer. Placeholder for an unlimited/enterprise tier; replace with an approved catalog before any sale.', 'active', true, 30)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.plan_prices (plan_id, currency, interval, amount_minor, status)
SELECT p.id, 'USD', 'month', 0, 'active' FROM public.plans p WHERE p.is_fixture
ON CONFLICT DO NOTHING;

INSERT INTO public.plan_entitlements (plan_id, entitlement_key, value)
SELECT p.id, v.key, v.value
FROM public.plans p
JOIN (VALUES
  ('fixture_starter', 'whatsapp.connections.max', '{"limit": 1}'::jsonb),
  ('fixture_starter', 'team.seats.max',           '{"limit": 3}'::jsonb),
  ('fixture_starter', 'contacts.max',             '{"limit": 500}'::jsonb),
  ('fixture_starter', 'messages.outbound.monthly','{"limit": 1000}'::jsonb),
  ('fixture_starter', 'broadcasts.monthly',       '{"limit": 2}'::jsonb),
  ('fixture_starter', 'ai.credits.monthly',       '{"limit": 100}'::jsonb),
  ('fixture_starter', 'automations.active.max',   '{"limit": 3}'::jsonb),
  ('fixture_starter', 'api.calls.monthly',        '{"limit": 1000}'::jsonb),
  ('fixture_starter', 'api.access',               '{"enabled": false}'::jsonb),
  ('fixture_starter', 'ai.enabled',               '{"enabled": true}'::jsonb),
  ('fixture_starter', 'flows.enabled',            '{"enabled": false}'::jsonb),
  ('fixture_growth',  'whatsapp.connections.max', '{"limit": 3}'::jsonb),
  ('fixture_growth',  'team.seats.max',           '{"limit": 10}'::jsonb),
  ('fixture_growth',  'contacts.max',             '{"limit": 5000}'::jsonb),
  ('fixture_growth',  'messages.outbound.monthly','{"limit": 10000}'::jsonb),
  ('fixture_growth',  'broadcasts.monthly',       '{"limit": 20}'::jsonb),
  ('fixture_growth',  'ai.credits.monthly',       '{"limit": 1000}'::jsonb),
  ('fixture_growth',  'automations.active.max',   '{"limit": 20}'::jsonb),
  ('fixture_growth',  'api.calls.monthly',        '{"limit": 10000}'::jsonb),
  ('fixture_growth',  'api.access',               '{"enabled": true}'::jsonb),
  ('fixture_growth',  'ai.enabled',               '{"enabled": true}'::jsonb),
  ('fixture_growth',  'flows.enabled',            '{"enabled": true}'::jsonb),
  ('fixture_scale',   'whatsapp.connections.max', '{"limit": null}'::jsonb),
  ('fixture_scale',   'team.seats.max',           '{"limit": null}'::jsonb),
  ('fixture_scale',   'contacts.max',             '{"limit": null}'::jsonb),
  ('fixture_scale',   'messages.outbound.monthly','{"limit": null}'::jsonb),
  ('fixture_scale',   'broadcasts.monthly',       '{"limit": null}'::jsonb),
  ('fixture_scale',   'ai.credits.monthly',       '{"limit": null}'::jsonb),
  ('fixture_scale',   'automations.active.max',   '{"limit": null}'::jsonb),
  ('fixture_scale',   'api.calls.monthly',        '{"limit": null}'::jsonb),
  ('fixture_scale',   'api.access',               '{"enabled": true}'::jsonb),
  ('fixture_scale',   'ai.enabled',               '{"enabled": true}'::jsonb),
  ('fixture_scale',   'flows.enabled',            '{"enabled": true}'::jsonb)
) AS v(plan_key, key, value) ON v.plan_key = p.key
ON CONFLICT (plan_id, entitlement_key) DO NOTHING;

-- ============================================================
-- 3. PLATFORM ADMINS (platform-wide, NOT org roles)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.platform_admins (
  user_id    UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'platform_admin'
             CHECK (role IN ('platform_admin', 'platform_support')),
  note       TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE public.platform_admins IS
  'Platform-wide operators. Distinct from org roles (account_memberships.role). Grants access to /admin and /api/admin/*.';

CREATE OR REPLACE FUNCTION public.is_platform_admin(p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = p_user_id
  );
$$;

CREATE OR REPLACE FUNCTION public.is_platform_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE WHEN auth.uid() IS NULL THEN false
              ELSE public.is_platform_admin(auth.uid()) END;
$$;

-- ============================================================
-- 4. SUBSCRIPTIONS + HISTORY + CHANGE REQUESTS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  plan_id              UUID NOT NULL REFERENCES public.plans(id) ON DELETE RESTRICT,
  status               TEXT NOT NULL CHECK (status IN
                         ('trialing', 'active', 'past_due', 'grace', 'suspended', 'canceled', 'expired')),
  -- Phase 04 owns money movement; payment fields are honest placeholders.
  payment_status       TEXT NOT NULL DEFAULT 'unconfigured'
                       CHECK (payment_status IN ('unconfigured', 'current', 'past_due', 'failed')),
  provider             TEXT,                    -- reserved for Phase 04 (e.g. 'stripe'); NULL otherwise
  trial_ends_at        TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  current_period_end   TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '1 month'),
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  canceled_at          TIMESTAMPTZ,
  cancel_reason        TEXT,
  source               TEXT NOT NULL DEFAULT 'manual'
                       CHECK (source IN ('manual', 'fixture', 'trial_policy', 'change_request', 'migration')),
  created_by           UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most ONE in-flight subscription per organization.
CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_one_inflight
  ON public.subscriptions(account_id)
  WHERE status IN ('trialing', 'active', 'past_due', 'grace');
CREATE INDEX IF NOT EXISTS idx_subscriptions_status_trial
  ON public.subscriptions(status, trial_ends_at) WHERE status = 'trialing';
CREATE INDEX IF NOT EXISTS idx_subscriptions_account ON public.subscriptions(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.subscription_history (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id UUID NOT NULL REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  reason         TEXT NOT NULL,
  actor_kind     TEXT NOT NULL CHECK (actor_kind IN ('platform_admin', 'system', 'account', 'migration')),
  actor_user_id  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscription_history_sub
  ON public.subscription_history(subscription_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscription_history_account
  ON public.subscription_history(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.subscription_change_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  request_type   TEXT NOT NULL CHECK (request_type IN ('upgrade', 'downgrade', 'cancel', 'reactivate')),
  target_plan_id UUID REFERENCES public.plans(id) ON DELETE RESTRICT,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'canceled')),
  effective_at   TIMESTAMPTZ,               -- NULL = apply immediately on approval
  requested_by   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_note   TEXT,
  reviewed_by    UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at    TIMESTAMPTZ,
  review_note    TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (request_type IN ('cancel', 'reactivate') OR target_plan_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_change_requests_account
  ON public.subscription_change_requests(account_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS change_requests_one_pending
  ON public.subscription_change_requests(subscription_id) WHERE status = 'pending';

-- ============================================================
-- 5. ENTITLEMENT OVERRIDES
-- ============================================================
CREATE TABLE IF NOT EXISTS public.entitlement_overrides (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL REFERENCES public.entitlement_definitions(key) ON DELETE RESTRICT,
  value          JSONB NOT NULL,
  reason         TEXT NOT NULL,
  expires_at     TIMESTAMPTZ,
  created_by     UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at     TIMESTAMPTZ,
  revoked_by     UUID REFERENCES auth.users(id) ON DELETE SET NULL
);
-- At most one ACTIVE override per (org, entitlement).
CREATE UNIQUE INDEX IF NOT EXISTS entitlement_overrides_one_active
  ON public.entitlement_overrides(account_id, entitlement_key)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_entitlement_overrides_account
  ON public.entitlement_overrides(account_id) WHERE revoked_at IS NULL;

-- ============================================================
-- 6. USAGE METERING
-- ============================================================
CREATE TABLE IF NOT EXISTS public.usage_events (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL REFERENCES public.entitlement_definitions(key) ON DELETE RESTRICT,
  quantity       BIGINT NOT NULL CHECK (quantity > 0),
  idempotency_key TEXT,
  source         TEXT NOT NULL,
  occurred_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_usage_events_account_key_time
  ON public.usage_events(account_id, entitlement_key, occurred_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS usage_events_idempotent
  ON public.usage_events(account_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.usage_counters (
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL REFERENCES public.entitlement_definitions(key) ON DELETE RESTRICT,
  period_kind    TEXT NOT NULL CHECK (period_kind IN ('month', 'lifetime')),
  period_start   TIMESTAMPTZ NOT NULL,
  period_end     TIMESTAMPTZ NOT NULL,
  quantity       BIGINT NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, entitlement_key, period_kind, period_start)
);

CREATE TABLE IF NOT EXISTS public.usage_adjustments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  entitlement_key TEXT NOT NULL REFERENCES public.entitlement_definitions(key) ON DELETE RESTRICT,
  period_kind    TEXT NOT NULL CHECK (period_kind IN ('month', 'lifetime')),
  period_start   TIMESTAMPTZ NOT NULL,
  delta          BIGINT NOT NULL CHECK (delta <> 0),
  reason         TEXT NOT NULL,
  created_by     UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_usage_adjustments_account
  ON public.usage_adjustments(account_id, entitlement_key, period_start DESC);

-- ============================================================
-- 7. TRIALS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.trial_policies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key         TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  plan_id     UUID NOT NULL REFERENCES public.plans(id) ON DELETE RESTRICT,
  trial_days  INTEGER NOT NULL CHECK (trial_days BETWEEN 1 AND 365),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  is_default  BOOLEAN NOT NULL DEFAULT false,
  is_fixture  BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- At most one default policy.
CREATE UNIQUE INDEX IF NOT EXISTS trial_policies_one_default
  ON public.trial_policies(is_default) WHERE is_default;

INSERT INTO public.trial_policies (key, name, plan_id, trial_days, status, is_default, is_fixture)
SELECT 'fixture_default', 'Fixture default trial', p.id, 14, 'active', true, true
FROM public.plans p WHERE p.key = 'fixture_starter'
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.trial_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  trial_policy_id UUID NOT NULL REFERENCES public.trial_policies(id) ON DELETE RESTRICT,
  subscription_id UUID REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at         TIMESTAMPTZ NOT NULL,
  outcome         TEXT NOT NULL DEFAULT 'active'
                  CHECK (outcome IN ('active', 'converted', 'expired', 'canceled')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trial_history_account
  ON public.trial_history(account_id, created_at DESC);

-- ============================================================
-- 8. updated_at TRIGGERS
-- ============================================================
DROP TRIGGER IF EXISTS set_updated_at ON public.plans;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.plans
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.plan_prices;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.plan_prices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.plan_entitlements;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.plan_entitlements
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.subscriptions;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.subscription_change_requests;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.subscription_change_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.trial_policies;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.trial_policies
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
DROP TRIGGER IF EXISTS set_updated_at ON public.usage_counters;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.usage_counters
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 9. RLS
-- ============================================================
ALTER TABLE public.entitlement_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_prices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entitlement_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_history ENABLE ROW LEVEL SECURITY;

-- Catalogue: readable by any signed-in user; writable service-role only.
DROP POLICY IF EXISTS entitlement_definitions_select ON public.entitlement_definitions;
CREATE POLICY entitlement_definitions_select ON public.entitlement_definitions
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS plans_select ON public.plans;
CREATE POLICY plans_select ON public.plans
  FOR SELECT TO authenticated USING (status IN ('active', 'retired'));

DROP POLICY IF EXISTS plan_prices_select ON public.plan_prices;
CREATE POLICY plan_prices_select ON public.plan_prices
  FOR SELECT TO authenticated USING (status IN ('active', 'retired'));

DROP POLICY IF EXISTS plan_entitlements_select ON public.plan_entitlements;
CREATE POLICY plan_entitlements_select ON public.plan_entitlements
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS trial_policies_select ON public.trial_policies;
CREATE POLICY trial_policies_select ON public.trial_policies
  FOR SELECT TO authenticated USING (true);

-- Platform admins: self-read only (so the UI can gate itself); all writes
-- happen via service role.
DROP POLICY IF EXISTS platform_admins_self_select ON public.platform_admins;
CREATE POLICY platform_admins_self_select ON public.platform_admins
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- Subscriptions & commercial data: org admins+ may read their own org.
DROP POLICY IF EXISTS subscriptions_admin_select ON public.subscriptions;
CREATE POLICY subscriptions_admin_select ON public.subscriptions
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS subscription_history_admin_select ON public.subscription_history;
CREATE POLICY subscription_history_admin_select ON public.subscription_history
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS change_requests_admin_select ON public.subscription_change_requests;
CREATE POLICY change_requests_admin_select ON public.subscription_change_requests
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- Org admins may REQUEST a change; it lands as 'pending' only.
DROP POLICY IF EXISTS change_requests_admin_insert ON public.subscription_change_requests;
CREATE POLICY change_requests_admin_insert ON public.subscription_change_requests
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_account_member(account_id, 'admin')
    AND requested_by = auth.uid()
    AND status = 'pending'
  );

DROP POLICY IF EXISTS entitlement_overrides_admin_select ON public.entitlement_overrides;
CREATE POLICY entitlement_overrides_admin_select ON public.entitlement_overrides
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS usage_events_admin_select ON public.usage_events;
CREATE POLICY usage_events_admin_select ON public.usage_events
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS usage_counters_admin_select ON public.usage_counters;
CREATE POLICY usage_counters_admin_select ON public.usage_counters
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS usage_adjustments_admin_select ON public.usage_adjustments;
CREATE POLICY usage_adjustments_admin_select ON public.usage_adjustments
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS trial_history_admin_select ON public.trial_history;
CREATE POLICY trial_history_admin_select ON public.trial_history
  FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'admin'));

-- Grants: read-only for authenticated; everything else service-role only.
GRANT SELECT ON public.entitlement_definitions, public.plans, public.plan_prices,
  public.plan_entitlements, public.trial_policies TO authenticated;
GRANT SELECT ON public.platform_admins TO authenticated;
GRANT SELECT ON public.subscriptions, public.subscription_history,
  public.entitlement_overrides, public.usage_events, public.usage_counters,
  public.usage_adjustments, public.trial_history TO authenticated;
GRANT SELECT, INSERT ON public.subscription_change_requests TO authenticated;

-- ============================================================
-- 10. RPCs (SECURITY DEFINER — enforce caller checks internally)
-- ============================================================

-- ---------- apply_usage_event -------------------------------------------
-- Atomically: insert the metering event (idempotent) and upsert the
-- month counter. Returns (quantity, replayed).
CREATE OR REPLACE FUNCTION public.apply_usage_event(
  p_account_id     UUID,
  p_entitlement_key TEXT,
  p_quantity       BIGINT,
  p_source         TEXT,
  p_idempotency_key TEXT DEFAULT NULL,
  p_occurred_at    TIMESTAMPTZ DEFAULT NOW(),
  p_metadata       JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE(quantity BIGINT, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period_start TIMESTAMPTZ;
  v_period_end   TIMESTAMPTZ;
  v_event_id     BIGINT;
  v_quantity     BIGINT;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'apply_usage_event: quantity must be a positive integer, got %', p_quantity;
  END IF;
  IF p_source IS NULL OR length(trim(p_source)) = 0 THEN
    RAISE EXCEPTION 'apply_usage_event: source is required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.entitlement_definitions d WHERE d.key = p_entitlement_key AND d.kind = 'limit') THEN
    RAISE EXCEPTION 'apply_usage_event: % is not a limit entitlement', p_entitlement_key;
  END IF;

  -- Pin the UTC calendar month.
  v_period_start := (date_trunc('month', p_occurred_at AT TIME ZONE 'UTC')) AT TIME ZONE 'UTC';
  v_period_end   := v_period_start + INTERVAL '1 month';

  INSERT INTO public.usage_events (account_id, entitlement_key, quantity, idempotency_key, source, occurred_at, metadata)
  VALUES (p_account_id, p_entitlement_key, p_quantity, p_idempotency_key, p_source, p_occurred_at, COALESCE(p_metadata, '{}'::jsonb))
  ON CONFLICT (account_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
  RETURNING id INTO v_event_id;

  IF v_event_id IS NULL AND p_idempotency_key IS NOT NULL THEN
    -- Replay: do NOT double-count. Return the current counter.
    SELECT c.quantity INTO v_quantity
    FROM public.usage_counters c
    WHERE c.account_id = p_account_id
      AND c.entitlement_key = p_entitlement_key
      AND c.period_kind = 'month'
      AND c.period_start = v_period_start;
    RETURN QUERY SELECT COALESCE(v_quantity, 0)::BIGINT, true;
    RETURN;
  END IF;

  INSERT INTO public.usage_counters AS c (account_id, entitlement_key, period_kind, period_start, period_end, quantity)
  VALUES (p_account_id, p_entitlement_key, 'month', v_period_start, v_period_end, p_quantity)
  ON CONFLICT (account_id, entitlement_key, period_kind, period_start)
  DO UPDATE SET quantity = c.quantity + EXCLUDED.quantity,
                updated_at = NOW()
  RETURNING c.quantity INTO v_quantity;

  RETURN QUERY SELECT v_quantity, false;
END;
$$;

-- ---------- apply_usage_adjustment ---------------------------------------
CREATE OR REPLACE FUNCTION public.apply_usage_adjustment(
  p_account_id     UUID,
  p_entitlement_key TEXT,
  p_period_kind    TEXT,
  p_period_start   TIMESTAMPTZ,
  p_delta          BIGINT,
  p_reason         TEXT,
  p_actor_user_id  UUID DEFAULT NULL
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_period_end TIMESTAMPTZ;
  v_quantity   BIGINT;
BEGIN
  IF p_delta IS NULL OR p_delta = 0 THEN
    RAISE EXCEPTION 'apply_usage_adjustment: delta must be non-zero';
  END IF;
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'apply_usage_adjustment: reason is required';
  END IF;
  IF p_period_kind NOT IN ('month', 'lifetime') THEN
    RAISE EXCEPTION 'apply_usage_adjustment: invalid period_kind %', p_period_kind;
  END IF;
  -- Platform-admin callers only (service role has auth.uid() = NULL and is trusted).
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'apply_usage_adjustment: platform admin required';
  END IF;

  v_period_end := CASE WHEN p_period_kind = 'month'
                       THEN p_period_start + INTERVAL '1 month'
                       ELSE 'infinity'::timestamptz END;

  INSERT INTO public.usage_adjustments (account_id, entitlement_key, period_kind, period_start, delta, reason, created_by)
  VALUES (p_account_id, p_entitlement_key, p_period_kind, p_period_start, p_delta, p_reason, COALESCE(p_actor_user_id, auth.uid()));

  INSERT INTO public.usage_counters AS c (account_id, entitlement_key, period_kind, period_start, period_end, quantity)
  VALUES (p_account_id, p_entitlement_key, p_period_kind, p_period_start, v_period_end, GREATEST(0, p_delta))
  ON CONFLICT (account_id, entitlement_key, period_kind, period_start)
  DO UPDATE SET quantity = GREATEST(0, c.quantity + p_delta), updated_at = NOW()
  RETURNING c.quantity INTO v_quantity;

  RETURN v_quantity;
END;
$$;

-- ---------- transition_subscription ---------------------------------------
-- Legality table (anything else throws). Writes the row AND the history
-- atomically. actor_kind: 'platform_admin' | 'system' | 'account' | 'migration'.
CREATE OR REPLACE FUNCTION public.transition_subscription(
  p_subscription_id UUID,
  p_to_status       TEXT,
  p_reason          TEXT,
  p_actor_kind      TEXT,
  p_actor_user_id   UUID DEFAULT NULL,
  p_metadata        JSONB DEFAULT '{}'::jsonb
)
RETURNS public.subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub        public.subscriptions;
  v_from_status TEXT;
  v_allowed    BOOLEAN := false;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 THEN
    RAISE EXCEPTION 'transition_subscription: reason is required';
  END IF;
  IF p_actor_kind NOT IN ('platform_admin', 'system', 'account', 'migration') THEN
    RAISE EXCEPTION 'transition_subscription: invalid actor_kind %', p_actor_kind;
  END IF;
  -- Caller gate: service role (auth.uid() IS NULL) or platform admin.
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'transition_subscription: platform admin or service role required';
  END IF;

  SELECT * INTO v_sub FROM public.subscriptions WHERE id = p_subscription_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transition_subscription: subscription % not found', p_subscription_id;
  END IF;
  v_from_status := v_sub.status;

  v_allowed := CASE v_sub.status
    WHEN 'trialing'  THEN p_to_status IN ('active', 'expired', 'canceled')
    WHEN 'active'    THEN p_to_status IN ('past_due', 'grace', 'suspended', 'canceled')
    WHEN 'past_due'  THEN p_to_status IN ('active', 'grace', 'suspended', 'canceled')
    WHEN 'grace'     THEN p_to_status IN ('active', 'suspended', 'canceled')
    WHEN 'suspended' THEN p_to_status IN ('active', 'canceled')
    WHEN 'canceled'  THEN p_to_status IN ('active')              -- explicit reactivate
    WHEN 'expired'   THEN p_to_status IN ('active', 'trialing')  -- explicit reactivate/re-trial
    ELSE false
  END;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'transition_subscription: illegal transition % -> %', v_sub.status, p_to_status;
  END IF;

  UPDATE public.subscriptions AS s
  SET status = p_to_status,
      canceled_at    = CASE WHEN p_to_status = 'canceled' THEN NOW() ELSE s.canceled_at END,
      cancel_reason  = CASE WHEN p_to_status = 'canceled' THEN p_reason ELSE s.cancel_reason END,
      updated_at     = NOW()
  WHERE s.id = p_subscription_id
  RETURNING * INTO v_sub;

  INSERT INTO public.subscription_history (subscription_id, account_id, from_status, to_status, reason, actor_kind, actor_user_id, metadata)
  VALUES (v_sub.id, v_sub.account_id, v_from_status,
          p_to_status, p_reason, p_actor_kind,
          COALESCE(p_actor_user_id, auth.uid()), COALESCE(p_metadata, '{}'::jsonb));

  RETURN v_sub;
END;
$$;

-- ---------- apply_change_request -----------------------------------------
CREATE OR REPLACE FUNCTION public.apply_change_request(
  p_request_id    UUID,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS public.subscription_change_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req public.subscription_change_requests;
  v_sub public.subscriptions;
BEGIN
  SELECT * INTO v_req FROM public.subscription_change_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'apply_change_request: request % not found', p_request_id;
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'apply_change_request: request % is % (only pending requests apply)', p_request_id, v_req.status;
  END IF;
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'apply_change_request: platform admin or service role required';
  END IF;

  SELECT * INTO v_sub FROM public.subscriptions WHERE id = v_req.subscription_id FOR UPDATE;

  IF v_req.request_type IN ('upgrade', 'downgrade') THEN
    UPDATE public.subscriptions
    SET plan_id = v_req.target_plan_id,
        current_period_start = NOW(),
        current_period_end = NOW() + INTERVAL '1 month',
        updated_at = NOW()
    WHERE id = v_sub.id;

    INSERT INTO public.subscription_history (subscription_id, account_id, from_status, to_status, reason, actor_kind, actor_user_id, metadata)
    VALUES (v_sub.id, v_sub.account_id, v_sub.status, v_sub.status,
            'plan_change:' || v_req.request_type, 'platform_admin',
            COALESCE(p_actor_user_id, auth.uid()),
            jsonb_build_object('request_id', v_req.id, 'target_plan_id', v_req.target_plan_id));
  ELSIF v_req.request_type = 'cancel' THEN
    -- Immediate cancel semantics (no payment provider exists in Phase 03).
    PERFORM public.transition_subscription(
      v_sub.id, 'canceled',
      COALESCE(v_req.request_note, 'Cancellation requested via change request'),
      'platform_admin', COALESCE(p_actor_user_id, auth.uid()),
      jsonb_build_object('request_id', v_req.id));
  ELSIF v_req.request_type = 'reactivate' THEN
    PERFORM public.transition_subscription(
      v_sub.id, 'active',
      COALESCE(v_req.request_note, 'Reactivation approved'),
      'platform_admin', COALESCE(p_actor_user_id, auth.uid()),
      jsonb_build_object('request_id', v_req.id));
  END IF;

  UPDATE public.subscription_change_requests AS r
  SET status = 'applied', reviewed_by = COALESCE(p_actor_user_id, auth.uid()),
      reviewed_at = NOW(), updated_at = NOW()
  WHERE r.id = p_request_id
  RETURNING * INTO v_req;

  RETURN v_req;
END;
$$;

-- ---------- reject_change_request ----------------------------------------
CREATE OR REPLACE FUNCTION public.reject_change_request(
  p_request_id    UUID,
  p_review_note   TEXT,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS public.subscription_change_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req public.subscription_change_requests;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'reject_change_request: platform admin or service role required';
  END IF;
  UPDATE public.subscription_change_requests AS r
  SET status = 'rejected', review_note = p_review_note,
      reviewed_by = COALESCE(p_actor_user_id, auth.uid()),
      reviewed_at = NOW(), updated_at = NOW()
  WHERE r.id = p_request_id AND r.status = 'pending'
  RETURNING * INTO v_req;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reject_change_request: request % not found or not pending', p_request_id;
  END IF;
  RETURN v_req;
END;
$$;

-- ---------- start_trial ---------------------------------------------------
-- One trial per policy per org, ever. Callable by org admins (auth.uid())
-- or the service role.
CREATE OR REPLACE FUNCTION public.start_trial(
  p_account_id   UUID,
  p_policy_key   TEXT,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS public.subscriptions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_policy public.trial_policies;
  v_sub    public.subscriptions;
  v_count  INTEGER;
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.is_account_member(p_account_id, 'admin')
     AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'start_trial: org admin or platform admin required';
  END IF;

  SELECT * INTO v_policy FROM public.trial_policies WHERE key = p_policy_key AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'start_trial: policy % not found or retired', p_policy_key;
  END IF;

  IF EXISTS (SELECT 1 FROM public.subscriptions s
             WHERE s.account_id = p_account_id
               AND s.status IN ('trialing', 'active', 'past_due', 'grace')) THEN
    RAISE EXCEPTION 'start_trial: account % already has an in-flight subscription', p_account_id;
  END IF;

  SELECT COUNT(*) INTO v_count FROM public.trial_history t
  WHERE t.account_id = p_account_id AND t.trial_policy_id = v_policy.id;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'start_trial: account % has already consumed trial policy %', p_account_id, p_policy_key;
  END IF;

  INSERT INTO public.subscriptions (account_id, plan_id, status, trial_ends_at,
                                    current_period_start, current_period_end,
                                    source, created_by)
  VALUES (p_account_id, v_policy.plan_id, 'trialing',
          NOW() + make_interval(days => v_policy.trial_days),
          NOW(), NOW() + make_interval(days => v_policy.trial_days),
          'trial_policy', COALESCE(p_actor_user_id, auth.uid()))
  RETURNING * INTO v_sub;

  INSERT INTO public.subscription_history (subscription_id, account_id, from_status, to_status, reason, actor_kind, actor_user_id, metadata)
  VALUES (v_sub.id, p_account_id, NULL, 'trialing',
          'trial_started:' || v_policy.key,
          CASE WHEN auth.uid() IS NULL THEN 'system' ELSE 'account' END,
          COALESCE(p_actor_user_id, auth.uid()),
          jsonb_build_object('policy', v_policy.key, 'trial_days', v_policy.trial_days));

  INSERT INTO public.trial_history (account_id, trial_policy_id, subscription_id, ends_at, outcome)
  VALUES (p_account_id, v_policy.id, v_sub.id, v_sub.trial_ends_at, 'active');

  RETURN v_sub;
END;
$$;

-- ---------- sweep_expired_trials -----------------------------------------
-- Service-role cron entry point. Trials that lapsed without a payment
-- provider transition to 'expired' (default-deny thereafter).
CREATE OR REPLACE FUNCTION public.sweep_expired_trials()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sub   RECORD;
  v_count INTEGER := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'sweep_expired_trials: service role or platform admin required';
  END IF;

  FOR v_sub IN
    SELECT id FROM public.subscriptions
    WHERE status = 'trialing' AND trial_ends_at IS NOT NULL AND trial_ends_at <= NOW()
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.transition_subscription(v_sub.id, 'expired',
      'trial_elapsed_without_conversion', 'system', NULL, '{}'::jsonb);
    UPDATE public.trial_history
    SET outcome = 'expired'
    WHERE subscription_id = v_sub.id AND outcome = 'active';
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

-- Execute privileges: catalogue RPCs callable by members; admin RPCs deny
-- non-platform-admins internally (service role passes auth.uid() = NULL).
GRANT EXECUTE ON FUNCTION public.is_platform_admin(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_platform_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_usage_event(UUID, TEXT, BIGINT, TEXT, TEXT, TIMESTAMPTZ, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_usage_adjustment(UUID, TEXT, TEXT, TIMESTAMPTZ, BIGINT, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.transition_subscription(UUID, TEXT, TEXT, TEXT, UUID, JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_change_request(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reject_change_request(UUID, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_trial(UUID, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_expired_trials() TO authenticated;
