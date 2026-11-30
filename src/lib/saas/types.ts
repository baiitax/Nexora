// ============================================================
// Phase 03 shared types — SaaS control plane.
// ============================================================

export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'past_due',
  'grace',
  'suspended',
  'canceled',
  'expired',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** Statuses that consume the "one in-flight subscription" slot. */
export const IN_FLIGHT_STATUSES: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'grace',
];

export type EntitlementKind = 'limit' | 'capability';

/** Limit value: `{ limit: number }` caps, `{ limit: null }` = unlimited. */
export interface LimitValue {
  limit: number | null;
}
/** Capability value. */
export interface CapabilityValue {
  enabled: boolean;
}
export type EntitlementValue = LimitValue | CapabilityValue;

export type EntitlementSource = 'plan' | 'override' | 'none' | 'invalid';

export interface ResolvedEntitlement<T extends EntitlementValue = EntitlementValue> {
  key: string;
  kind: EntitlementKind;
  value: T;
  /** Where the effective value came from. 'none' ⇒ default-deny. */
  source: EntitlementSource;
}

export type ResolvedEntitlements = Record<string, ResolvedEntitlement>;

export interface CapacityDecision {
  allowed: boolean;
  limit: number | null;
  current: number;
  requesting: number;
  /** null ⇒ unlimited */
  remaining: number | null;
  source: EntitlementSource;
  entitlementKey: string;
}

export interface MonthlyCheckDecision extends CapacityDecision {
  /** Current month counter quantity when known. */
  periodStart: string | null;
}

export interface SubscriptionRow {
  id: string;
  account_id: string;
  plan_id: string;
  status: SubscriptionStatus;
  payment_status: string;
  provider: string | null;
  trial_ends_at: string | null;
  current_period_start: string;
  current_period_end: string;
  cancel_at_period_end: boolean;
  source: string;
  created_at: string;
  updated_at: string;
}

export interface ChangeRequestRow {
  id: string;
  account_id: string;
  subscription_id: string;
  request_type: 'upgrade' | 'downgrade' | 'cancel' | 'reactivate';
  target_plan_id: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'applied' | 'canceled';
  requested_by: string;
  created_at: string;
}
