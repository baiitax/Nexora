// ============================================================
// Org-facing commercial summary — everything the Billing tab
// needs in one round trip, resolved server-side with the
// caller's (RLS-scoped) client. Never returns other orgs' data.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { resolveEntitlements } from './entitlements/resolve';
import { getCurrentMonthSnapshot } from './usage/meter';
import { currentMonthLabel } from './usage/periods';
import { listChangeRequests } from './lifecycle/change-requests';
import { listTrialHistory } from './lifecycle/trials';
import { getInFlightSubscriptionRow } from './lifecycle/subscriptions';
import { ENTITLEMENT_KEYS } from './entitlements/catalogue';

const METER_KEYS = [
  ENTITLEMENT_KEYS.messagesOutboundMonthly,
  ENTITLEMENT_KEYS.broadcastsMonthly,
  ENTITLEMENT_KEYS.aiCreditsMonthly,
  ENTITLEMENT_KEYS.apiCallsMonthly,
] as const;

export interface OrgCommercialSummary {
  subscription: {
    id: string;
    status: string;
    planKey: string;
    planName: string;
    planIsFixture: boolean;
    trialEndsAt: string | null;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    paymentStatus: string;
  } | null;
  entitlements: Record<string, { kind: string; value: unknown; source: string }>;
  usage: { entitlementKey: string; quantity: number }[];
  usagePeriod: string;
  changeRequests: unknown[];
  trialHistory: unknown[];
  /** Active plans the org may request to move to (fixtures included until an approved catalog replaces them). */
  availablePlans: { id: string; key: string; name: string; description: string; isFixture: boolean }[];
}

export async function getOrgCommercialSummary(
  db: SupabaseClient,
  accountId: string,
): Promise<OrgCommercialSummary> {
  const subscription = await getInFlightSubscriptionRow(db, accountId);

  let planKey = 'none';
  let planName = 'No subscription';
  let planIsFixture = false;
  if (subscription) {
    const { data: plan } = await db
      .from('plans')
      .select('key, name, is_fixture')
      .eq('id', subscription.plan_id)
      .maybeSingle();
    planKey = (plan?.key as string) ?? 'unknown';
    planName = (plan?.name as string) ?? 'Unknown plan';
    planIsFixture = Boolean(plan?.is_fixture);
  }

  const [entitlements, usage, changeRequests, trialHistory, plansRes] = await Promise.all([
    resolveEntitlements(db, accountId),
    getCurrentMonthSnapshot(db, accountId, [...METER_KEYS]),
    listChangeRequests(db, accountId, 10),
    listTrialHistory(db, accountId, 5),
    db
      .from('plans')
      .select('id, key, name, description, is_fixture')
      .eq('status', 'active')
      .order('sort_order'),
  ]);
  const availablePlans = (plansRes.data ?? []).map((p) => ({
    id: p.id as string,
    key: p.key as string,
    name: p.name as string,
    description: (p.description as string) ?? '',
    isFixture: Boolean(p.is_fixture),
  }));

  return {
    subscription: subscription
      ? {
          id: subscription.id,
          status: subscription.status,
          planKey,
          planName,
          planIsFixture,
          trialEndsAt: subscription.trial_ends_at,
          currentPeriodStart: subscription.current_period_start,
          currentPeriodEnd: subscription.current_period_end,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
          paymentStatus: subscription.payment_status,
        }
      : null,
    entitlements: Object.fromEntries(
      Object.entries(entitlements).map(([k, v]) => [
        k,
        { kind: v.kind, value: v.value, source: v.source },
      ]),
    ),
    usage: usage.map((u) => ({ entitlementKey: u.entitlementKey, quantity: u.quantity })),
    usagePeriod: currentMonthLabel(),
    changeRequests,
    trialHistory,
    availablePlans,
  };
}
