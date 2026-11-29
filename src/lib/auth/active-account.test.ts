import { describe, it, expect } from "vitest";
import {
  pickActiveMembership,
  type OrgMembership,
} from "./active-account";

const PERSONAL: OrgMembership = {
  accountId: "acct-personal",
  accountName: "Chinedu’s account",
  role: "owner",
  defaultCurrency: "NGN",
  joinedAt: "2025-01-01T00:00:00Z",
};

const WORKSPACE: OrgMembership = {
  accountId: "acct-workspace",
  accountName: "Acme Trading Ltd",
  role: "agent",
  defaultCurrency: "SAR",
  joinedAt: "2025-06-15T00:00:00Z",
};

const MEMBERSHIPS = [PERSONAL, WORKSPACE] as const;

describe("pickActiveMembership", () => {
  it("returns null for a user with no active memberships", () => {
    expect(pickActiveMembership([], "acct-workspace")).toBeNull();
  });

  it("honours the preferred id when it matches an active membership", () => {
    expect(pickActiveMembership(MEMBERSHIPS, "acct-workspace")).toBe(WORKSPACE);
  });

  it("falls back to the first membership when the hint is unknown", () => {
    expect(pickActiveMembership(MEMBERSHIPS, "acct-deleted")).toBe(PERSONAL);
  });

  it("falls back to the first membership when the hint is empty/blank", () => {
    expect(pickActiveMembership(MEMBERSHIPS, "")).toBe(PERSONAL);
    expect(pickActiveMembership(MEMBERSHIPS, "   ")).toBe(PERSONAL);
    expect(pickActiveMembership(MEMBERSHIPS, null)).toBe(PERSONAL);
    expect(pickActiveMembership(MEMBERSHIPS, undefined)).toBe(PERSONAL);
  });

  it("returns the only membership for single-org users regardless of hint", () => {
    expect(pickActiveMembership([PERSONAL], "acct-workspace")).toBe(PERSONAL);
    expect(pickActiveMembership([PERSONAL], null)).toBe(PERSONAL);
  });
});
