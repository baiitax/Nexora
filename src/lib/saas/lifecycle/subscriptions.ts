// ============================================================
// Subscription lifecycle operations (app-facing).
//
// Mutations go through SECURITY DEFINER RPCs (063 §10) so the
// row + its append-only history move atomically and the caller
// gate (platform admin or service role) is enforced in the DB.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { IN_FLIGHT_STATUSES, type SubscriptionRow, type SubscriptionStatus } from '../types';

export async function getInFlightSubscriptionRow(
  db: SupabaseClient,
  accountId: string,
): Promise<SubscriptionRow | null> {
  const { data, error } = await db
    .from('subscriptions')
    .select(
      'id, account_id, plan_id, status, payment_status, provider, trial_ends_at, current_period_start, current_period_end, cancel_at_period_end, source, created_at, updated_at',
    )
    .eq('account_id', accountId)
    .in('status', [...IN_FLIGHT_STATUSES])
    .maybeSingle();
  if (error) {
    console.error('[saas] in-flight lookup failed', error.message);
    return null;
  }
  return (data as SubscriptionRow | null) ?? null;
}

export async function listSubscriptionHistory(
  db: SupabaseClient,
  subscriptionId: string,
  limit = 50,
) {
  const { data, error } = await db
    .from('subscription_history')
    .select('id, from_status, to_status, reason, actor_kind, actor_user_id, created_at')
    .eq('subscription_id', subscriptionId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('[saas] history read failed', error.message);
    return [];
  }
  return data ?? [];
}

export interface TransitionInput {
  subscriptionId: string;
  toStatus: SubscriptionStatus;
  reason: string;
  actorKind: 'platform_admin' | 'system' | 'account' | 'migration';
  actorUserId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function transitionSubscription(
  db: SupabaseClient,
  input: TransitionInput,
): Promise<{ ok: boolean; subscription: SubscriptionRow | null; error?: string }> {
  const { data, error } = await db.rpc('transition_subscription', {
    p_subscription_id: input.subscriptionId,
    p_to_status: input.toStatus,
    p_reason: input.reason,
    p_actor_kind: input.actorKind,
    p_actor_user_id: input.actorUserId ?? null,
    p_metadata: input.metadata ?? {},
  });
  if (error) {
    console.error('[saas] transition failed', { id: input.subscriptionId, error: error.message });
    return { ok: false, subscription: null, error: error.message };
  }
  return { ok: true, subscription: data as unknown as SubscriptionRow };
}

/** Platform-admin manual subscription creation (e.g. approved fixture onboarding). */
export async function createManualSubscription(
  db: SupabaseClient,
  input: { accountId: string; planId: string; createdBy: string; source?: string },
): Promise<{ ok: boolean; subscription: SubscriptionRow | null; error?: string }> {
  const row = {
    account_id: input.accountId,
    plan_id: input.planId,
    status: 'active' as const,
    source: input.source ?? 'manual',
    created_by: input.createdBy,
  };
  const { data, error } = await db
    .from('subscriptions')
    .insert(row)
    .select()
    .single();
  if (error) {
    console.error('[saas] manual subscription failed', error.message);
    return { ok: false, subscription: null, error: error.message };
  }
  // Audit the creation through the history table (no status transition).
  await db.from('subscription_history').insert({
    subscription_id: (data as { id: string }).id,
    account_id: input.accountId,
    from_status: null,
    to_status: 'active',
    reason: 'manual_subscription_created',
    actor_kind: 'platform_admin',
    actor_user_id: input.createdBy,
    metadata: {},
  });
  return { ok: true, subscription: data as unknown as SubscriptionRow };
}
