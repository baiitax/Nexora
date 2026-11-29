// ============================================================
// Active-organization resolution — shared pure logic.
//
// NEXORA users belong to many organizations. Exactly one is
// "active" at a time; the choice is a client-side UX hint (a
// cookie / localStorage key) that the SERVER revalidates against
// `account_memberships` on every request — it is never trusted
// as proof of access on its own (PRD §4.3).
//
// This module is isomorphic and dependency-free so the same
// selection rules run in route handlers, RSC data loaders, client
// hooks and unit tests.
// ============================================================

import type { AccountRole } from "./roles";

export interface OrgMembership {
  accountId: string;
  accountName: string;
  role: AccountRole;
  defaultCurrency: string;
  /** ISO timestamp of when the membership was created (for stable ordering). */
  joinedAt: string | null;
}

/** Name of the active-organization selection cookie (server-set, httpOnly). */
export const ACTIVE_ACCOUNT_COOKIE = "nx_active_account";
/** localStorage key mirroring the cookie for pure-client UX hints. */
export const ACTIVE_ACCOUNT_STORAGE_KEY = "nx.activeAccount";

/**
 * Pick the active membership from a list of active memberships.
 *
 * Rules, in order:
 *   1. `preferredId` (the cookie value / storage hint) wins when it
 *      names an active membership.
 *   2. Otherwise the FIRST membership in the provided order — the
 *      caller passes rows ordered by `joined_at ASC`, so a user's
 *      personal account (always first) is the natural default.
 *   3. `null` when the user has no active membership at all.
 *
 * Memberships are assumed already filtered to `status='active'`;
 * this function never invents access.
 */
export function pickActiveMembership(
  memberships: readonly OrgMembership[],
  preferredId?: string | null,
): OrgMembership | null {
  if (memberships.length === 0) return null;
  const hint = preferredId?.trim();
  if (hint) {
    const match = memberships.find((m) => m.accountId === hint);
    if (match) return match;
  }
  return memberships[0];
}
