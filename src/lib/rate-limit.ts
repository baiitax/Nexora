/**
 * Rate limiter — two backends, one call site contract.
 *
 * PRODUCTION (multi-instance): a Postgres-backed fixed window shared
 * by every instance of the app (`check_rate_limit()`, migration 065).
 * Used whenever a service-role client can be built
 * (NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY). This is the
 * default behaviour on any real deployment — serverless fan-out,
 * multiple nodes, rolling restarts all share the counters.
 *
 * FALLBACK (dev / test / single-process): a per-process in-memory
 * fixed window, used when the service role is not configured (unit
 * tests, local dev without keys) or when the RPC itself errors.
 * RPC failure is NOT fail-open — it is logged loudly and the call is
 * throttled by the local bucket instead. A limiter that silently does
 * nothing is worse than one that under-shares.
 *
 * Trade-offs:
 *   - Fixed window (not sliding/token bucket) — simple, O(1), atomic.
 *     Burst-at-window-edge remains possible, as with any fixed window.
 *   - The Postgres backend adds one round trip per limited call. Only
 *     the guarded endpoints pay (they already hit the DB elsewhere).
 *   - Cleanup is opportunistic (~1% of calls) plus the window roll;
 *     no cron required.
 */

import { NextResponse } from 'next/server';
import { getT } from '@/lib/i18n/translate';
import { serviceDb } from '@/lib/saas/db';

const t = getT('LibErrors');

export interface RateLimitOptions {
  /** Max requests allowed in `windowMs`. */
  limit: number;
  /** Window size, milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  success: boolean;
  /** Requests still allowed in the current window. */
  remaining: number;
  /** Unix ms when the bucket refills. */
  reset: number;
  limit: number;
}

// ============================================================
// In-memory backend (fallback)
// ============================================================

interface Entry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Entry>();

const LIGHT_SWEEP_EVERY = 1000;
let callsSinceSweep = 0;

function sweepExpired(now: number) {
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}

function checkRateLimitMemory(key: string, opts: RateLimitOptions): RateLimitResult {
  const now = Date.now();

  callsSinceSweep += 1;
  if (callsSinceSweep >= LIGHT_SWEEP_EVERY) {
    callsSinceSweep = 0;
    sweepExpired(now);
  }

  const entry = buckets.get(key);

  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + opts.windowMs });
    return { success: true, remaining: opts.limit - 1, reset: now + opts.windowMs, limit: opts.limit };
  }

  if (entry.count >= opts.limit) {
    return { success: false, remaining: 0, reset: entry.resetAt, limit: opts.limit };
  }

  entry.count += 1;
  return {
    success: true,
    remaining: opts.limit - entry.count,
    reset: entry.resetAt,
    limit: opts.limit,
  };
}

/** Test-only: distributed mode is bypassed when the RPC is absent, so
 *  clearing the memory state is enough to isolate unit tests. */
export function __resetRateLimitForTests() {
  buckets.clear();
  callsSinceSweep = 0;
}

// ============================================================
// Distributed backend (Postgres RPC, migration 065)
// ============================================================

interface CheckRateLimitRow {
  allowed: boolean;
  remaining: number;
  reset_at: string;
}

async function checkRateLimitDistributed(
  key: string,
  opts: RateLimitOptions,
): Promise<RateLimitResult | null> {
  try {
    const db = serviceDb();
    // Unit-test mocks of `@/lib/saas/db` provide `from` only — treat a
    // missing RPC as "not configured" rather than an error, and fall
    // back silently to the memory bucket.
    if (typeof (db as { rpc?: unknown }).rpc !== 'function') return null;
    const { data, error } = await db.rpc('check_rate_limit', {
      p_key: key,
      p_limit: opts.limit,
      p_window_ms: opts.windowMs,
    });
    if (error) {
      // serviceDb() throws when env is absent → memory fallback upstream.
      console.error('[rate-limit] distributed check failed — using local bucket', error.message);
      return null;
    }
    const row = (data as CheckRateLimitRow[] | null)?.[0];
    if (!row) {
      console.error('[rate-limit] distributed check returned no row — using local bucket');
      return null;
    }
    return {
      success: row.allowed === true,
      remaining: Math.max(0, Number(row.remaining) || 0),
      reset: new Date(row.reset_at).getTime(),
      limit: opts.limit,
    };
  } catch (err) {
    if (err instanceof Error && /SUPABASE_SERVICE_ROLE_KEY is not configured/.test(err.message)) {
      return null; // quiet fallback: dev/test without service credentials
    }
    console.error('[rate-limit] distributed check threw — using local bucket', err);
    return null;
  }
}

/**
 * Check (and consume) one unit of budget for `key`.
 *
 * Distributed when a service-role client is available; otherwise the
 * in-memory fallback. Async on purpose — the RPC is one round trip.
 */
export async function checkRateLimit(
  key: string,
  opts: RateLimitOptions,
): Promise<RateLimitResult> {
  const distributed = await checkRateLimitDistributed(key, opts);
  return distributed ?? checkRateLimitMemory(key, opts);
}

/**
 * Standard 429 response with the headers clients expect (RFC 6585 +
 * draft-ietf-httpapi-ratelimit-headers). Callers just `return` this.
 */
export function getClientIp(request: Request): string {
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) {
    const hops = forwardedFor
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean);
    const proxyAppended = hops[hops.length - 1];
    if (proxyAppended) return proxyAppended;
  }
  return 'unknown';
}

export function rateLimitResponse(result: RateLimitResult): NextResponse {
  const retryAfterSec = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return NextResponse.json(
    {
      error: t('rateLimitExceeded'),
      retry_after_seconds: retryAfterSec,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSec),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': String(Math.ceil(result.reset / 1000)),
      },
    },
  );
}

/** Preconfigured budgets, tweak here not at call sites. */
export const RATE_LIMITS = {
  /** Individual message send. 60/min per user = one per second
   *  sustained, comfortable for a live human typing. */
  send: { limit: 60, windowMs: 60_000 },
  /** Broadcast dispatch. NOT one call per campaign: the wizard fans a
   *  campaign out over `/api/whatsapp/broadcast` in batches of 10
   *  recipients, roughly one call every 1–2 s, so a 1 000-recipient
   *  send is ~100 calls over several minutes. This bucket was 5/min on
   *  the assumption of one call per campaign, which meant everything
   *  past the first ~50 recipients came back 429 and was recorded as a
   *  failed recipient (issue #472). 60/min per user carries the wizard's
   *  pacing with headroom while still bounding a script in a loop;
   *  Meta's own per-number limits remain the real throughput ceiling. */
  broadcast: { limit: 60, windowMs: 60_000 },
  /** Reaction add/swap/remove. More permissive than send — users
   *  fidget with reactions and a single "swap" is actually two calls
   *  (remove + add) under the hood. */
  react: { limit: 120, windowMs: 60_000 },
  /** Invitation peek (public, per-IP). 30/min lets a forwarded link
   *  retry a handful of times under flaky connectivity without
   *  enabling brute-force token enumeration. With 256-bit tokens the
   *  enumeration risk is theoretical; this is belt-and-braces. */
  invitationPeek: { limit: 30, windowMs: 60_000 },
  /** Invitation redeem (authed, per-IP+user). Tighter than peek —
   *  successful redemption mutates two profiles and an invite row, so
   *  the abuse surface is "spam join attempts." */
  invitationRedeem: { limit: 10, windowMs: 60_000 },
  /** Admin-only account / member-management actions: create/revoke
   *  invitation, rename account, change member role, remove member,
   *  transfer ownership. 30/min per user is comfortably above any
   *  realistic legitimate use (the Members tab is a clicks-only UI)
   *  while still bounding accidental abuse from a script run in a
   *  loop or a compromised admin session spamming role flips. */
  adminAction: { limit: 30, windowMs: 60_000 },
  /** Public REST API (`/api/v1/*`), keyed per API key. 120/min ≈ 2
   *  req/s sustained — comfortable for a polling integration or an
   *  automation firing on inbound events, while bounding a runaway
   *  script. The Postgres backend shares counters across instances. */
  publicApi: { limit: 120, windowMs: 60_000 },
  /** AI draft-reply generation, per user. 20/min is generous for an
   *  agent clicking "Draft with AI" while working a thread, and bounds
   *  spend on the account's own LLM key against an accidental
   *  hold-down / script. */
  aiDraft: { limit: 20, windowMs: 60_000 },
  /** AI draft-reply generation, per account. Caps the WHOLE team's
   *  draws on the one shared BYO provider key — without this, N agents
   *  each under their per-user limit could still stampede the account's
   *  key past the provider's own rate limit. 60/min ≈ three busy agents
   *  drafting flat-out. */
  aiDraftAccount: { limit: 60, windowMs: 60_000 },
  /** AI auto-reply generation, per account. The per-conversation cap
   *  (`auto_reply_max_per_conversation`) bounds one thread; this bounds
   *  the whole account across threads, so a burst of inbound from many
   *  customers at once can't run the BYO key past the provider's limit
   *  or the owner's budget. 30/min is generous for organic inbound while
   *  capping a stampede; excess inbounds simply don't get an auto-reply
   *  (they still land in the inbox for a human). */
  aiAutoReplyAccount: { limit: 30, windowMs: 60_000 },
  whatsappAdmin: { limit: 30, windowMs: 60_000 },
  whatsappHealth: { limit: 30, windowMs: 60_000 },
  whatsappMedia: { limit: 240, windowMs: 60_000 },
  automationTrigger: { limit: 30, windowMs: 60_000 },
  /** Entitlement pre-check probe (`/api/saas/check`), per user+account.
   *  A form/wizard calls this at most a few times per user action, so
   *  30/min leaves generous headroom for legit UI while bounding a
   *  scripted probe of the plan catalogue. */
  saasCheck: { limit: 30, windowMs: 60_000 },
} as const;
