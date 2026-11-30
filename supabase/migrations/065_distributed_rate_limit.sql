-- ============================================================
-- 065_distributed_rate_limit.sql
--
-- Phase 03 acceptance-preparation remediation: the application's
-- rate limiter was per-process (in-memory fixed window), which
-- silently defeats limits on any multi-instance deployment
-- (Vercel serverless fan-out, multiple nodes, rolling deploys).
--
-- This migration adds a Postgres-backed fixed-window limiter that
-- every instance of the app shares:
--   rate_limit_buckets — one row per key, (key → window_start, count)
--   check_rate_limit() — one atomic INSERT ... ON CONFLICT statement
--     (row lock serializes concurrent hits on the same key) returning
--     allowed / remaining / reset_at. Fixed window: the first hit in
--     a window starts it; the window rolls wholesale after window_ms.
--
-- SECURITY DEFINER, granted to service_role only (the app calls it
-- with the service role). authenticated/anon/PUBLIC get nothing —
-- the table is not readable or writable outside the function, and
-- RLS is enabled with no policies as a second barrier.
--
-- Additive. Idempotent — safe to re-run.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  key          TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL,
  count        BIGINT NOT NULL DEFAULT 0 CHECK (count >= 0)
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
-- No policies: direct table access is denied even for roles with
-- table grants. All access goes through check_rate_limit().

REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM anon;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM authenticated;
GRANT ALL ON TABLE public.rate_limit_buckets TO service_role;

CREATE OR REPLACE FUNCTION public.check_rate_limit(
  p_key       TEXT,
  p_limit     INTEGER,
  p_window_ms INTEGER
)
RETURNS TABLE(allowed boolean, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now    timestamptz := now();
  v_window interval    := make_interval(secs => p_window_ms / 1000.0);
  v_row    record;
BEGIN
  IF p_key IS NULL OR char_length(p_key) = 0 OR char_length(p_key) > 512 THEN
    RAISE EXCEPTION 'p_key must be 1..512 characters' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000000 THEN
    RAISE EXCEPTION 'p_limit must be 1..1000000' USING ERRCODE = '22023';
  END IF;
  IF p_window_ms IS NULL OR p_window_ms < 100 OR p_window_ms > 86400000 THEN
    RAISE EXCEPTION 'p_window_ms must be 100..86400000' USING ERRCODE = '22023';
  END IF;

  -- Opportunistic cleanup of stale buckets (~1% of calls), so the
  -- table self-drains without a cron job.
  IF random() < 0.01 THEN
    DELETE FROM public.rate_limit_buckets
    WHERE window_start < v_now - interval '1 hour';
  END IF;

  INSERT INTO public.rate_limit_buckets AS rl (key, window_start, count)
  VALUES (p_key, v_now, 1)
  ON CONFLICT (key) DO UPDATE SET
    window_start = CASE WHEN rl.window_start + v_window <= v_now THEN v_now ELSE rl.window_start END,
    count        = CASE WHEN rl.window_start + v_window <= v_now THEN 1 ELSE rl.count + 1 END
  RETURNING rl.window_start, rl.count INTO v_row;

  RETURN QUERY
  SELECT
    (v_row.count <= p_limit),
    GREATEST(0, p_limit - v_row.count)::integer,
    v_row.window_start + v_window;
END;
$$;

REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

COMMIT;
