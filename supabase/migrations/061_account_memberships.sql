-- ============================================================
-- 061_account_memberships.sql — Multi-organization membership
--                               (NEXORA Phase 01 foundation)
--
-- Turns wacrm's "one account per user" tenancy into NEXORA's
-- multi-organization model: a user can belong to any number of
-- organizations, with one active organization per session context,
-- selected in the app and validated server-side on every request.
--
-- WHAT CHANGES
--   1. New `account_memberships` table (the source of truth for
--      org membership); backfilled from `profiles`.
--   2. `is_account_member(...)` reimplemented to check active
--      memberships — EVERY existing RLS policy that calls it keeps
--      working unchanged, and now honours multi-org membership.
--   3. Signup trigger creates a membership row for the personal
--      account (in addition to the existing account + profile).
--   4. `list_my_accounts()` RPC for the organization switcher.
--   5. Member-management RPCs (`set_member_role`,
--      `remove_account_member`, `transfer_account_ownership`) now
--      take an explicit `p_account_id` — one user may be owner of
--      org A and agent of org B, so "my account" is no longer
--      well-defined without it. Old single-arg forms are dropped.
--      Removal semantics change: the removed user is NOT relocated
--      to a fresh account unless they would otherwise be left with
--      no organization at all.
--   6. `redeem_invitation` becomes additive — accepting an
--      invitation never moves or deletes the caller's existing
--      account(s) or data (strictly better than the 017 design,
--      which refused the invite unless the caller's personal
--      account was completely empty).
--   7. `profiles.account_id` / `profiles.account_role` are kept as
--      LEGACY MIRRORS of "the caller's last-used organization" for
--      backwards compatibility. They are no longer authoritative;
--      the app must resolve tenancy from `account_memberships`.
--      Drop them in a later migration once no code reads them.
--
-- SAFETY / ROLLBACK
--   - Purely additive schema: no existing table is altered except
--     function redefinitions and one trigger.
--   - Backfill is idempotent (`ON CONFLICT DO NOTHING`).
--   - RLS policies on existing tables are untouched; they gain
--     multi-org semantics through the reimplemented helper.
--   - Removed users keep `status='removed'` rows — re-inviting
--     reactivates the same row (see redeem_invitation).
--
-- Deploy order: run this migration FIRST, deploy the app second.
-- The app falls back to the legacy profile mirror when the
-- membership tables/RPCs are absent, so a brief window of
-- mixed-version operation is safe in either order.
-- ============================================================

-- ============================================================
-- 1. MEMBERSHIP TABLE
-- ============================================================
CREATE TABLE IF NOT EXISTS public.account_memberships (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES auth.users(id)      ON DELETE CASCADE,
  role        account_role_enum NOT NULL DEFAULT 'viewer',
  status      TEXT NOT NULL DEFAULT 'active'
              CHECK (status IN ('active', 'suspended', 'removed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, user_id)
);

-- 017 enforced "one account per owner" (idx_accounts_one_per_owner).
-- Multi-organization makes multiple owned orgs legal — a user can own
-- their personal org and a client's org. Ownership of an org is now
-- tracked by memberships (role='owner'); owner_user_id remains a
-- denormalized convenience pointer. Dropping the unique index is what
-- unlocks multi-org ownership — without it the ownership transfer RPC
-- deadlocks on the constraint.
DROP INDEX IF EXISTS public.idx_accounts_one_per_owner;

CREATE INDEX IF NOT EXISTS idx_account_memberships_user_active
  ON public.account_memberships (user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_account_memberships_account_active
  ON public.account_memberships (account_id) WHERE status = 'active';

ALTER TABLE public.account_memberships ENABLE ROW LEVEL SECURITY;

DROP TRIGGER IF EXISTS set_updated_at ON public.account_memberships;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.account_memberships
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Members may read the roster of any organization they actively
-- belong to (needed for team lists, assignment UI). Writes go
-- exclusively through the SECURITY DEFINER RPCs below — there are
-- deliberately NO insert/update/delete policies for authenticated.
DROP POLICY IF EXISTS account_memberships_select ON public.account_memberships;
CREATE POLICY account_memberships_select ON public.account_memberships
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.account_memberships mine
      WHERE mine.account_id = account_memberships.account_id
        AND mine.user_id = auth.uid()
        AND mine.status = 'active'
    )
  );

GRANT SELECT ON public.account_memberships TO authenticated;

-- Backfill: one active membership per existing profile that is
-- attached to an account. Idempotent.
INSERT INTO public.account_memberships (account_id, user_id, role, status)
SELECT p.account_id, p.user_id, COALESCE(p.account_role, 'owner'::account_role_enum), 'active'
FROM public.profiles p
WHERE p.account_id IS NOT NULL
ON CONFLICT (account_id, user_id) DO NOTHING;

-- ============================================================
-- 2. ROLE RANK HELPER (single definition, shared)
-- ============================================================
CREATE OR REPLACE FUNCTION public.account_role_rank(p_role account_role_enum)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE p_role
    WHEN 'owner'  THEN 4
    WHEN 'admin'  THEN 3
    WHEN 'agent'  THEN 2
    WHEN 'viewer' THEN 1
  END;
$$;

-- ============================================================
-- 3. is_account_member — REIMPLEMENTED OVER MEMBERSHIPS
--
-- Same signature as before (017), same role hierarchy. Every
-- existing policy that calls this function now evaluates active
-- membership rows instead of the profiles mirror — this is the
-- entire RLS cutover, in one place.
-- ============================================================
CREATE OR REPLACE FUNCTION public.is_account_member(
  target_account_id UUID,
  min_role account_role_enum DEFAULT 'viewer'
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.account_memberships m
    WHERE m.account_id = target_account_id
      AND m.user_id = auth.uid()
      AND m.status = 'active'
      AND public.account_role_rank(m.role) >= public.account_role_rank(min_role)
  );
$$;

ALTER FUNCTION public.is_account_member(UUID, account_role_enum) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.is_account_member(UUID, account_role_enum) TO authenticated, service_role;

-- ============================================================
-- 4. SIGNUP TRIGGER — create membership for personal account
-- ============================================================
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
DROP FUNCTION IF EXISTS public.handle_new_user();

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_full_name TEXT;
  v_account_id UUID;
BEGIN
  v_full_name := COALESCE(NEW.raw_user_meta_data->>'full_name', '');

  INSERT INTO public.accounts (name, owner_user_id)
  VALUES (COALESCE(NULLIF(v_full_name, ''), NEW.email, 'My account'), NEW.id)
  RETURNING id INTO v_account_id;

  INSERT INTO public.profiles (user_id, full_name, email, account_id, account_role)
  VALUES (NEW.id, v_full_name, NEW.email, v_account_id, 'owner');

  INSERT INTO public.account_memberships (account_id, user_id, role, status)
  VALUES (v_account_id, NEW.id, 'owner', 'active')
  ON CONFLICT (account_id, user_id) DO NOTHING;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Failed to bootstrap account/profile/membership for user %: %', NEW.id, SQLERRM;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.handle_new_user() OWNER TO postgres;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ============================================================
-- 5. list_my_accounts() — organization switcher feed
--
-- Returns the caller's active memberships with the account meta
-- the switcher needs. SECURITY DEFINER so it keeps working even
-- if the memberships RLS policy is tightened later.
-- ============================================================
CREATE OR REPLACE FUNCTION public.list_my_accounts()
RETURNS TABLE (
  account_id UUID,
  name TEXT,
  role account_role_enum,
  default_currency TEXT,
  joined_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT a.id, a.name, m.role, a.default_currency, m.created_at
  FROM public.account_memberships m
  JOIN public.accounts a ON a.id = m.account_id
  WHERE m.user_id = auth.uid()
    AND m.status = 'active'
  ORDER BY m.created_at ASC;
$$;

ALTER FUNCTION public.list_my_accounts() OWNER TO postgres;
GRANT EXECUTE ON FUNCTION public.list_my_accounts() TO authenticated;

-- ============================================================
-- 6. Member-management RPCs — explicit account context
--
-- OLD single-account-context forms are dropped and replaced with
-- versions taking p_account_id as the first argument. The app
-- resolves the caller's ACTIVE organization server-side and
-- passes it explicitly — the browser never gets to choose which
-- org an admin action lands in.
-- ============================================================

-- ---- set_member_role(p_account_id, p_user_id, p_new_role) ----
DROP FUNCTION IF EXISTS public.set_member_role(UUID, account_role_enum);

CREATE OR REPLACE FUNCTION public.set_member_role(
  p_account_id UUID,
  p_user_id UUID,
  p_new_role account_role_enum
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role account_role_enum;
  v_target_role account_role_enum;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  -- Deterministic lock order for the two profile rows involved
  -- (047/055 anti-deadlock discipline, kept).
  PERFORM 1
  FROM profiles
  WHERE user_id IN (auth.uid(), p_user_id)
  ORDER BY user_id
  FOR UPDATE;

  -- Caller must hold an active admin+ membership in THIS account.
  SELECT m.role INTO v_caller_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = auth.uid() AND m.status = 'active';

  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'You are not a member of this organization' USING ERRCODE = '42501';
  END IF;
  IF public.account_role_rank(v_caller_role) < public.account_role_rank('admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;

  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot change your own role' USING ERRCODE = '22023';
  END IF;

  -- Target must be an active member of this account.
  SELECT m.role INTO v_target_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = p_user_id AND m.status = 'active';

  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'Target user is not a member of this organization' USING ERRCODE = '22023';
  END IF;

  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Use transfer_account_ownership to demote an owner' USING ERRCODE = '22023';
  END IF;
  IF p_new_role = 'owner' THEN
    RAISE EXCEPTION 'Use transfer_account_ownership to promote to owner' USING ERRCODE = '22023';
  END IF;

  UPDATE public.account_memberships
  SET role = p_new_role, updated_at = NOW()
  WHERE account_id = p_account_id AND user_id = p_user_id AND status = 'active';

  -- Keep the legacy profiles mirror coherent for the org it
  -- mirrors (no-op when the user's mirror points elsewhere).
  UPDATE public.profiles
  SET account_role = p_new_role
  WHERE user_id = p_user_id AND account_id = p_account_id;
END;
$$;

ALTER FUNCTION public.set_member_role(UUID, UUID, account_role_enum) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_member_role(UUID, UUID, account_role_enum) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_member_role(UUID, UUID, account_role_enum) TO authenticated;

-- ---- remove_account_member(p_account_id, p_user_id) ----
--
-- Removal semantics change vs 018: the removed user is simply
-- dropped from the organization. If they hold no OTHER active
-- membership afterwards, a fresh personal account is created for
-- them (mirror of the signup path) so they are never stranded
-- with zero organizations. Returns the account the removed user
-- now sits on as owner when a personal account was created,
-- otherwise NULL.
DROP FUNCTION IF EXISTS public.remove_account_member(UUID);

CREATE OR REPLACE FUNCTION public.remove_account_member(
  p_account_id UUID,
  p_user_id UUID
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role account_role_enum;
  v_target_role account_role_enum;
  v_target_name TEXT;
  v_target_email TEXT;
  v_remaining INTEGER;
  v_new_account_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  -- Deterministic lock order (user_id ascending) for the two
  -- profile rows involved — the same anti-deadlock discipline the
  -- single-account RPCs used (047/055).
  PERFORM 1
  FROM profiles
  WHERE user_id IN (auth.uid(), p_user_id)
  ORDER BY user_id
  FOR UPDATE;

  SELECT m.role INTO v_caller_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = auth.uid() AND m.status = 'active';

  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'You are not a member of this organization' USING ERRCODE = '42501';
  END IF;
  IF public.account_role_rank(v_caller_role) < public.account_role_rank('admin') THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;

  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Cannot remove yourself; transfer ownership or leave the organization instead'
      USING ERRCODE = '22023';
  END IF;

  SELECT m.role INTO v_target_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = p_user_id AND m.status = 'active';

  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'Target user is not a member of this organization' USING ERRCODE = '22023';
  END IF;

  IF v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Cannot remove the organization owner; transfer ownership first'
      USING ERRCODE = '22023';
  END IF;

  -- Mark removed FIRST so the "remaining memberships" count below
  -- excludes this organization.
  UPDATE public.account_memberships
  SET status = 'removed', updated_at = NOW()
  WHERE account_id = p_account_id AND user_id = p_user_id;

  -- Preserve the 055 integrity property: conversations the removed
  -- member was assigned INSIDE THIS ORG are released back to the
  -- unassigned pool. (Their assignments in other organizations are
  -- none of this function's business.)
  UPDATE conversations
  SET assigned_agent_id = NULL
  WHERE account_id = p_account_id
    AND assigned_agent_id = p_user_id;

  -- Repoint the legacy profiles mirror if it was mirroring the
  -- organization being removed from.
  PERFORM 1 FROM public.profiles WHERE user_id = p_user_id AND account_id = p_account_id;
  IF FOUND THEN
    SELECT COUNT(*) INTO v_remaining
    FROM public.account_memberships
    WHERE user_id = p_user_id AND status = 'active';

    IF v_remaining > 0 THEN
      -- Mirror the oldest remaining active membership.
      UPDATE public.profiles p
      SET account_id = (
            SELECT m.account_id FROM public.account_memberships m
            WHERE m.user_id = p_user_id AND m.status = 'active'
            ORDER BY m.created_at ASC LIMIT 1
          ),
          account_role = (
            SELECT m.role FROM public.account_memberships m
            WHERE m.user_id = p_user_id AND m.status = 'active'
            ORDER BY m.created_at ASC LIMIT 1
          )
      WHERE p.user_id = p_user_id;
    ELSE
      -- No organizations left — create a personal account so the
      -- removed user is never stranded (mirrors signup).
      SELECT full_name, email INTO v_target_name, v_target_email
      FROM public.profiles WHERE user_id = p_user_id;

      INSERT INTO public.accounts (name, owner_user_id)
      VALUES (COALESCE(NULLIF(v_target_name, ''), v_target_email, 'My account'), p_user_id)
      RETURNING id INTO v_new_account_id;

      INSERT INTO public.account_memberships (account_id, user_id, role, status)
      VALUES (v_new_account_id, p_user_id, 'owner', 'active');

      UPDATE public.profiles
      SET account_id = v_new_account_id, account_role = 'owner'
      WHERE user_id = p_user_id;
    END IF;
  END IF;

  RETURN v_new_account_id;
END;
$$;

ALTER FUNCTION public.remove_account_member(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_account_member(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remove_account_member(UUID, UUID) TO authenticated;

-- ---- transfer_account_ownership(p_account_id, p_new_owner_user_id) ----
DROP FUNCTION IF EXISTS public.transfer_account_ownership(UUID);

CREATE OR REPLACE FUNCTION public.transfer_account_ownership(
  p_account_id UUID,
  p_new_owner_user_id UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role account_role_enum;
  v_target_role account_role_enum;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  -- Deterministic lock order for the two profile rows involved
  -- (047/055 anti-deadlock discipline, kept).
  PERFORM 1
  FROM profiles
  WHERE user_id IN (auth.uid(), p_new_owner_user_id)
  ORDER BY user_id
  FOR UPDATE;

  SELECT m.role INTO v_caller_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = auth.uid() AND m.status = 'active';

  IF v_caller_role IS NULL THEN
    RAISE EXCEPTION 'You are not a member of this organization' USING ERRCODE = '42501';
  END IF;

  IF v_caller_role <> 'owner' THEN
    RAISE EXCEPTION 'Only the organization owner can transfer ownership' USING ERRCODE = '42501';
  END IF;

  IF p_new_owner_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You are already the owner' USING ERRCODE = '22023';
  END IF;

  SELECT m.role INTO v_target_role
  FROM public.account_memberships m
  WHERE m.account_id = p_account_id AND m.user_id = p_new_owner_user_id AND m.status = 'active';

  IF v_target_role IS NULL THEN
    RAISE EXCEPTION 'Target user is not a member of this organization' USING ERRCODE = '22023';
  END IF;

  -- Promote the target first, then demote the caller — the account
  -- never observably has zero owners and never observably has two
  -- (all within this one transaction).
  UPDATE public.account_memberships
  SET role = 'owner', updated_at = NOW()
  WHERE account_id = p_account_id AND user_id = p_new_owner_user_id;

  UPDATE public.account_memberships
  SET role = 'admin', updated_at = NOW()
  WHERE account_id = p_account_id AND user_id = auth.uid();

  -- Legacy mirrors.
  UPDATE public.profiles SET account_role = 'owner'
  WHERE user_id = p_new_owner_user_id AND account_id = p_account_id;
  UPDATE public.profiles SET account_role = 'admin'
  WHERE user_id = auth.uid() AND account_id = p_account_id;

  UPDATE public.accounts SET owner_user_id = p_new_owner_user_id, updated_at = NOW()
  WHERE id = p_account_id;
END;
$$;

ALTER FUNCTION public.transfer_account_ownership(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.transfer_account_ownership(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transfer_account_ownership(UUID, UUID) TO authenticated;

-- ============================================================
-- 7. redeem_invitation — ADDITIVE multi-org join
--
-- Accepting an invitation creates/reactivates a membership row
-- for the invited organization. It NEVER touches the caller's
-- other organization(s), their profile mirror (unless unset), or
-- any of their data. Single-use and expiry semantics unchanged.
-- ============================================================
CREATE OR REPLACE FUNCTION public.redeem_invitation(
  p_token_hash TEXT
) RETURNS UUID  -- the joined account_id
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_inv account_invitations%ROWTYPE;
  v_existing_status TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM public.account_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invitation not found' USING ERRCODE = '22023';
  END IF;
  IF v_inv.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invitation has already been redeemed' USING ERRCODE = '22023';
  END IF;
  IF v_inv.expires_at <= NOW() THEN
    RAISE EXCEPTION 'Invitation has expired' USING ERRCODE = '22023';
  END IF;

  SELECT m.status INTO v_existing_status
  FROM public.account_memberships m
  WHERE m.account_id = v_inv.account_id AND m.user_id = v_caller_id;

  IF v_existing_status = 'active' THEN
    RAISE EXCEPTION 'You are already a member of this organization' USING ERRCODE = '23505';
  END IF;

  -- Additive join — creates or reactivates a membership. Other
  -- organizations are never affected.
  INSERT INTO public.account_memberships (account_id, user_id, role, status)
  VALUES (v_inv.account_id, v_caller_id, v_inv.role, 'active')
  ON CONFLICT (account_id, user_id) DO UPDATE
    SET role = EXCLUDED.role, status = 'active', updated_at = NOW();

  -- The legacy profiles mirror only tracks users with no mirror at
  -- all (pre-017 backfilled rows all have one). Otherwise the
  -- caller's active-organization selection in the app governs.
  UPDATE public.profiles
  SET account_id = v_inv.account_id, account_role = v_inv.role
  WHERE user_id = v_caller_id AND account_id IS NULL;

  UPDATE public.account_invitations
  SET accepted_at = NOW(),
      accepted_by_user_id = v_caller_id
  WHERE id = v_inv.id;

  RETURN v_inv.account_id;
END;
$$;

ALTER FUNCTION public.redeem_invitation(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_invitation(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.redeem_invitation(TEXT) TO authenticated;
