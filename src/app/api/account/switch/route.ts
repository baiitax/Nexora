// ============================================================
// POST /api/account/switch
//
// Switch the caller's ACTIVE organization. NEXORA allows one user
// to belong to many organizations; exactly one is active at a time.
//
// Body: { "accountId": "<uuid>" }
//
// The target organization MUST be one of the caller's active
// memberships (resolved server-side in `getCurrentAccount()`). The
// selection is stored in an httpOnly `nx_active_account` cookie —
// the server revalidates it against `account_memberships` on every
// request, so the cookie is a routing hint, never an authorization
// grant (PRD §4.3).
// ============================================================

import { NextResponse } from "next/server";

import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";
import { ACTIVE_ACCOUNT_COOKIE } from "@/lib/auth/active-account";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  try {
    // Any authenticated user may switch — minimum bar is "viewer" in
    // the target org, enforced below via the memberships list.
    const ctx = await getCurrentAccount();

    const limit = await checkRateLimit(
      `account:switch:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as
      | { accountId?: unknown }
      | null;
    const accountId = body?.accountId;

    if (typeof accountId !== "string" || !UUID_RE.test(accountId)) {
      return NextResponse.json(
        { error: "A valid accountId is required" },
        { status: 400 },
      );
    }

    const membership = ctx.memberships?.find((m) => m.accountId === accountId);
    if (!ctx.memberships || !membership) {
      // Deliberately indistinguishable between "org doesn't exist" and
      // "org exists but you're not an active member" — no org oracle.
      return NextResponse.json(
        { error: "You are not a member of that organization" },
        { status: 403 },
      );
    }

    const res = NextResponse.json({
      account: { id: membership.accountId, name: membership.accountName, role: membership.role },
      accounts: ctx.memberships,
    });
    res.cookies.set(ACTIVE_ACCOUNT_COOKIE, membership.accountId, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });
    return res;
  } catch (err) {
    return toErrorResponse(err);
  }
}
