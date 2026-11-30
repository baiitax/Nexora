// /api/admin/me — lightweight gate probe for client UI (sidebar/menu).
import { NextResponse } from 'next/server';

import { createClient } from '@/lib/supabase/server';

export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ isAdmin: false });
  const { data } = await supabase
    .from('platform_admins')
    .select('role')
    .eq('user_id', user.id)
    .maybeSingle();
  return NextResponse.json(
    data ? { isAdmin: true, role: data.role } : { isAdmin: false },
  );
}
