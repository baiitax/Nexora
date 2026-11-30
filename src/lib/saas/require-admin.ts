// ============================================================
// Platform-admin gate for API routes and server components.
// Uses the caller's session client (RLS self-read on
// platform_admins is enough to answer "am I one?").
// ============================================================

import { createClient } from '@/lib/supabase/server';

export class AdminApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AdminApiError';
  }
}

export interface PlatformAdminContext {
  userId: string;
  role: 'platform_admin' | 'platform_support';
}

/**
 * Resolve the caller's platform-admin context or throw AdminApiError.
 * 401 unauthenticated · 403 not a platform admin.
 */
export async function requirePlatformAdmin(): Promise<PlatformAdminContext> {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();
  if (error || !user) {
    throw new AdminApiError(401, 'Authentication required');
  }
  const { data, error: lookupError } = await supabase
    .from('platform_admins')
    .select('role')
    .eq('user_id', user.id)
    .maybeSingle();
  if (lookupError) {
    console.error('[saas] platform_admins lookup failed', lookupError.message);
    throw new AdminApiError(500, 'Admin lookup failed');
  }
  if (!data) {
    throw new AdminApiError(403, 'Platform admin privileges required');
  }
  return { userId: user.id, role: data.role as PlatformAdminContext['role'] };
}

export function adminErrorResponse(err: unknown): { status: number; body: { error: string } } {
  if (err instanceof AdminApiError) {
    return { status: err.status, body: { error: err.message } };
  }
  const message = err instanceof Error ? err.message : 'Unexpected error';
  console.error('[saas] admin route error', message);
  return { status: 500, body: { error: 'Internal error' } };
}
