'use client';

import { useEffect, useState } from 'react';
import { ShieldCheck, ShieldX, Loader2 } from 'lucide-react';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * Client-side gate matching the server-side enforcement in
 * /api/admin/*: if the caller is not a platform admin we render a
 * forbidden card instead of the admin surface. The API routes are the
 * real boundary — hiding the UI is convenience, not authorization.
 */
export function AdminGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<'loading' | 'ok' | 'denied'>('loading');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/admin/me')
      .then((r) => (r.ok ? r.json() : { isAdmin: false }))
      .then((d) => {
        if (!cancelled) setState(d?.isAdmin ? 'ok' : 'denied');
      })
      .catch(() => {
        if (!cancelled) setState('denied');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (state === 'loading') {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (state === 'denied') {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldX className="h-5 w-5 text-red-400" /> Forbidden
          </CardTitle>
          <CardDescription>
            This area is restricted to NEXORA platform operators. If you believe you need access,
            ask an existing platform admin to grant it (platform_admins table).
          </CardDescription>
        </CardHeader>
        <CardContent />
      </Card>
    );
  }
  return (
    <div>
      <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-200">
        <ShieldCheck className="h-4 w-4" />
        Platform admin surface — every action here is audited (subscription_history /
        entitlement_overrides / usage_adjustments). Fixture plans are not commercial truth.
      </div>
      {children}
    </div>
  );
}
