// ============================================================
// Change requests — upgrade / downgrade / cancel / reactivate.
//
// Org admins create them (RLS: INSERT pending only). Platform
// admins apply or reject them through the RPCs, which move the
// subscription and the request status atomically.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { ChangeRequestRow } from '../types';

export interface RequestChangeInput {
  accountId: string;
  subscriptionId: string;
  requestType: 'upgrade' | 'downgrade' | 'cancel' | 'reactivate';
  targetPlanId?: string | null;
  requestedBy: string;
  note?: string | null;
}

export async function requestChange(
  db: SupabaseClient,
  input: RequestChangeInput,
): Promise<{ ok: boolean; request: ChangeRequestRow | null; error?: string }> {
  if (input.requestType !== 'cancel' && input.requestType !== 'reactivate' && !input.targetPlanId) {
    return { ok: false, request: null, error: 'targetPlanId is required for plan changes' };
  }
  const { data, error } = await db
    .from('subscription_change_requests')
    .insert({
      account_id: input.accountId,
      subscription_id: input.subscriptionId,
      request_type: input.requestType,
      target_plan_id: input.targetPlanId ?? null,
      status: 'pending',
      requested_by: input.requestedBy,
      request_note: input.note ?? null,
    })
    .select()
    .single();
  if (error) {
    // The one-pending-per-subscription unique index gives a stable error here.
    return { ok: false, request: null, error: error.message };
  }
  return { ok: true, request: data as unknown as ChangeRequestRow };
}

export async function applyChangeRequest(
  db: SupabaseClient,
  requestId: string,
  actorUserId: string | null,
): Promise<{ ok: boolean; request: ChangeRequestRow | null; error?: string }> {
  const { data, error } = await db.rpc('apply_change_request', {
    p_request_id: requestId,
    p_actor_user_id: actorUserId,
  });
  if (error) {
    console.error('[saas] apply_change_request failed', { requestId, error: error.message });
    return { ok: false, request: null, error: error.message };
  }
  return { ok: true, request: data as unknown as ChangeRequestRow };
}

export async function rejectChangeRequest(
  db: SupabaseClient,
  requestId: string,
  reviewNote: string,
  actorUserId: string | null,
): Promise<{ ok: boolean; request: ChangeRequestRow | null; error?: string }> {
  const { data, error } = await db.rpc('reject_change_request', {
    p_request_id: requestId,
    p_review_note: reviewNote,
    p_actor_user_id: actorUserId,
  });
  if (error) {
    return { ok: false, request: null, error: error.message };
  }
  return { ok: true, request: data as unknown as ChangeRequestRow };
}

export async function listChangeRequests(
  db: SupabaseClient,
  accountId: string,
  limit = 20,
) {
  const { data, error } = await db
    .from('subscription_change_requests')
    .select('id, request_type, target_plan_id, status, requested_by, review_note, created_at, reviewed_at')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    console.error('[saas] change-request list failed', error.message);
    return [];
  }
  return data ?? [];
}

/** Platform-admin queue: all pending requests across orgs. */
export async function listPendingChangeRequests(db: SupabaseClient, limit = 100) {
  const { data, error } = await db
    .from('subscription_change_requests')
    .select('id, account_id, subscription_id, request_type, target_plan_id, requested_by, request_note, created_at')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(limit);
  if (error) {
    console.error('[saas] pending queue failed', error.message);
    return [];
  }
  return data ?? [];
}
