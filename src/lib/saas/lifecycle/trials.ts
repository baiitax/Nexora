// ============================================================
// Trial lifecycle — policies, starting, sweeping.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { SubscriptionRow } from '../types';

export async function listTrialPolicies(db: SupabaseClient) {
  const { data, error } = await db
    .from('trial_policies')
    .select('id, key, name, plan_id, trial_days, status, is_default, is_fixture')
    .order('trial_days', { ascending: true });
  if (error) {
    console.error('[saas] trial policies read failed', error.message);
    return [];
  }
  return data ?? [];
}

export async function listTrialHistory(
  db: SupabaseClient,
  accountId: string,
  limit = 20,
) {
  const { data, error } = await db
    .from('trial_history')
    .select('id, trial_policy_id, subscription_id, started_at, ends_at, outcome, created_at')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('[saas] trial history read failed', error.message);
    return [];
  }
  return data ?? [];
}

export async function startTrial(
  db: SupabaseClient,
  accountId: string,
  policyKey: string,
  actorUserId: string | null,
): Promise<{ ok: boolean; subscription: SubscriptionRow | null; error?: string }> {
  const { data, error } = await db.rpc('start_trial', {
    p_account_id: accountId,
    p_policy_key: policyKey,
    p_actor_user_id: actorUserId,
  });
  if (error) {
    console.error('[saas] start_trial failed', { accountId, error: error.message });
    return { ok: false, subscription: null, error: error.message };
  }
  return { ok: true, subscription: data as unknown as SubscriptionRow };
}

/** Cron entry point; service role. Returns number of trials expired. */
export async function sweepExpiredTrials(
  db: SupabaseClient,
): Promise<{ ok: boolean; expired: number; error?: string }> {
  const { data, error } = await db.rpc('sweep_expired_trials');
  if (error) {
    console.error('[saas] sweep_expired_trials failed', error.message);
    return { ok: false, expired: 0, error: error.message };
  }
  return { ok: true, expired: (data as number) ?? 0 };
}
