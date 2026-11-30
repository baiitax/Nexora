// ============================================================
// Subscription lifecycle — the status machine is defined once,
// here (pure, unit-tested) and mirrored inside the
// `transition_subscription` RPC (defense in depth: the RPC is the
// atomic gate, this module gives the app a typed view).
// ============================================================

import type { SubscriptionStatus } from '../types';

export const ALLOWED_TRANSITIONS: Record<SubscriptionStatus, readonly SubscriptionStatus[]> = {
  trialing: ['active', 'expired', 'canceled'],
  active: ['past_due', 'grace', 'suspended', 'canceled'],
  past_due: ['active', 'grace', 'suspended', 'canceled'],
  grace: ['active', 'suspended', 'canceled'],
  suspended: ['active', 'canceled'],
  canceled: ['active'], // explicit reactivate only
  expired: ['active', 'trialing'], // explicit reactivate / re-trial only
};

export function canTransition(from: SubscriptionStatus, to: SubscriptionStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

/** Statuses where the org keeps product access (subject to entitlements). */
export const ACCESS_GRANTING: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due',
  'grace',
];

export function grantsAccess(status: SubscriptionStatus | null | undefined): boolean {
  return !!status && (ACCESS_GRANTING as readonly string[]).includes(status);
}
