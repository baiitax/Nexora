// ============================================================
// Service-role database handle + platform-admin gate.
//
// The service role sees across orgs; every exported caller must
// treat it as privileged and hand results to callers scoped to
// the org they authorised. API routes gate with `requirePlatformAdmin`
// before touching anything here.
// ============================================================

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let _service: SupabaseClient | null = null;

/** Service-role client (cached). Falls back to the passed client in tests/dev. */
export function serviceDb(fallback?: SupabaseClient): SupabaseClient {
  if (_service) return _service;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    if (url && key) {
      _service = createClient(url, key, { auth: { persistSession: false } });
      return _service;
    }
  } catch {
    /* fall through */
  }
  if (fallback) return fallback;
  throw new Error('serviceDb: SUPABASE_SERVICE_ROLE_KEY is not configured');
}

export async function isPlatformAdmin(
  db: SupabaseClient,
  userId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) {
    console.error('[saas] platform_admin lookup failed', error.message);
    return false;
  }
  return !!data;
}

export class PlatformAdminRequiredError extends Error {
  constructor() {
    super('Platform admin privileges required');
    this.name = 'PlatformAdminRequiredError';
  }
}

/** Throws PlatformAdminRequiredError unless the user is a platform admin. */
export async function assertPlatformAdmin(
  db: SupabaseClient,
  userId: string,
): Promise<void> {
  if (!(await isPlatformAdmin(db, userId))) throw new PlatformAdminRequiredError();
}
