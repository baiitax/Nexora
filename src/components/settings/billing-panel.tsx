'use client';

/**
 * Settings → Billing & plan (Phase 03).
 *
 * Org-admin-only surface. Shows the org's subscription, the effective
 * entitlements (with their source: plan / override), this month's metered
 * usage against plan allowances, and lets the org *request* a plan change
 * or cancellation — it never moves money and never mutates the
 * subscription by itself (platform admins review in /admin).
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Loader2,
  BadgeCheck,
  Clock,
  Info,
  Send,
  AlertCircle,
} from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsPanelHead } from './settings-panel-head';

interface Summary {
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
  changeRequests: {
    id: string;
    request_type: string;
    status: string;
    target_plan_id: string | null;
    request_note?: string | null;
    created_at: string;
  }[];
  trialHistory: { id: string; outcome: string; ends_at: string }[];
  availablePlans: { id: string; key: string; name: string; description: string; isFixture: boolean }[];
}

const METER_LABELS: Record<string, string> = {
  'messages.outbound.monthly': 'Outbound messages',
  'broadcasts.monthly': 'Broadcasts',
  'ai.credits.monthly': 'AI credits',
  'api.calls.monthly': 'API calls',
};
const CAPACITY_LABELS: Record<string, string> = {
  'whatsapp.connections.max': 'WhatsApp connections',
  'team.seats.max': 'Team seats',
  'contacts.max': 'Contacts',
  'automations.active.max': 'Active automations',
};
const CAPABILITY_LABELS: Record<string, string> = {
  'api.access': 'Public API access',
  'ai.enabled': 'AI features',
  'flows.enabled': 'Flows',
};

function limitOf(v: unknown): number | null | undefined {
  if (v && typeof v === 'object' && 'limit' in v) {
    return (v as { limit: number | null }).limit;
  }
  return undefined;
}
function enabledOf(v: unknown): boolean | undefined {
  if (v && typeof v === 'object' && 'enabled' in v) {
    return (v as { enabled: boolean }).enabled;
  }
  return undefined;
}

export function BillingPanel() {
  const { accountRole } = useAuth();
  const isAdmin = accountRole === 'owner' || accountRole === 'admin';

  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [targetPlanId, setTargetPlanId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetch('/api/saas/summary')
      .then(async (r) => {
        if (r.status === 403) throw new Error('Billing is visible to organization admins only.');
        if (!r.ok) throw new Error('Failed to load billing summary');
        return r.json();
      })
      .then((d) => {
        setSummary(d.summary);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(() => {
    if (isAdmin) load();
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <div>
        <SettingsPanelHead title="Billing & plan" description="Commercial details for this organization." />
        <Card className="mt-4">
          <CardContent className="flex items-center gap-3 pt-6 text-sm text-muted-foreground">
            <AlertCircle className="h-5 w-5" /> Ask an organization owner or admin to view billing.
          </CardContent>
        </Card>
      </div>
    );
  }

  const requestChange = async (requestType: 'upgrade' | 'downgrade' | 'cancel' | 'reactivate') => {
    setBusy(true);
    setNotice(null);
    const res = await fetch('/api/saas/change-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestType,
        targetPlanId: requestType === 'upgrade' || requestType === 'downgrade' ? targetPlanId : null,
        note: note.trim() || null,
      }),
    });
    setBusy(false);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? 'Request failed');
      return;
    }
    setNote('');
    setNotice('Request filed — a platform admin will review it. Nothing changes until then.');
    load();
  };

  if (error) {
    return (
      <div>
        <SettingsPanelHead title="Billing & plan" description="Commercial details for this organization." />
        <p className="mt-4 text-sm text-red-400">{error}</p>
      </div>
    );
  }
  if (!summary) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const sub = summary.subscription;
  const pending = summary.changeRequests.find((r) => r.status === 'pending');
  const statusVariant = sub?.status === 'active' || sub?.status === 'trialing' ? 'default' : 'secondary';

  return (
    <div>
      <SettingsPanelHead
        title="Billing & plan"
        description="Your organization's subscription, allowances and usage. Upgrades and cancellations are reviewed by the NEXORA team — nothing here moves money."
      />

      {notice && <p className="mt-3 text-sm text-emerald-400">{notice}</p>}

      <Card className="mt-4">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-lg">
              <BadgeCheck className="h-5 w-5" />
              {sub ? sub.planName : 'No subscription'}
            </CardTitle>
            {sub && <Badge variant={statusVariant}>{sub.status}</Badge>}
          </div>
          <CardDescription>
            {sub ? (
              <>
                {sub.planIsFixture && 'Fixture plan (not a commercial offer). '}
                Current period ends {new Date(sub.currentPeriodEnd).toLocaleDateString()}.
                {sub.trialEndsAt && <> Trial ends {new Date(sub.trialEndsAt).toLocaleDateString()}.</>}
                {' '}Payment setup: pending — activated when billing launches.
              </>
            ) : (
              'This organization has no subscription yet and all allowances are zero (default deny). Ask a platform admin to assign a plan.'
            )}
          </CardDescription>
        </CardHeader>
        {pending && (
          <CardContent>
            <p className="flex items-center gap-2 text-sm text-amber-300">
              <Clock className="h-4 w-4" /> A “{pending.request_type}” request is pending review
              (filed {new Date(pending.created_at).toLocaleDateString()}).
            </p>
          </CardContent>
        )}
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">Usage this month ({summary.usagePeriod})</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          {summary.usage.map((u) => {
            const ent = summary.entitlements[u.entitlementKey];
            const limit = limitOf(ent?.value);
            const pct =
              typeof limit === 'number' && limit > 0
                ? Math.min(100, Math.round((u.quantity / limit) * 100))
                : limit === 0
                  ? 100
                  : 0;
            return (
              <div key={u.entitlementKey} className="rounded-lg border border-border p-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">{METER_LABELS[u.entitlementKey] ?? u.entitlementKey}</span>
                  <span className="text-xs text-muted-foreground">
                    {u.quantity}{typeof limit === 'number' ? ` / ${limit}` : limit === null ? ' / ∞' : ''}
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={`h-full transition-all ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`}
                    style={{ width: `${Math.max(2, pct)}%` }}
                  />
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">Allowances</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-1.5 text-sm">
          {Object.entries(CAPACITY_LABELS).map(([key, label]) => {
            const ent = summary.entitlements[key];
            const limit = limitOf(ent?.value);
            return (
              <div key={key} className="flex items-center justify-between border-b border-border/50 py-1.5 last:border-0">
                <span>{label}</span>
                <span className="text-muted-foreground">
                  {limit === null ? 'unlimited' : limit ?? 0}
                  {ent?.source === 'override' && <Badge variant="outline" className="ml-2">override</Badge>}
                </span>
              </div>
            );
          })}
          {Object.entries(CAPABILITY_LABELS).map(([key, label]) => {
            const ent = summary.entitlements[key];
            const enabled = enabledOf(ent?.value) ?? false;
            return (
              <div key={key} className="flex items-center justify-between border-b border-border/50 py-1.5 last:border-0">
                <span>{label}</span>
                <span className="text-muted-foreground">
                  {enabled ? 'included' : 'not included'}
                  {ent?.source === 'override' && <Badge variant="outline" className="ml-2">override</Badge>}
                </span>
              </div>
            );
          })}
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">Request a change</CardTitle>
          <CardDescription>
            Requests are reviewed by a NEXORA platform admin. Plans shown are the current catalogue (fixtures until commercial launch).
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1">
              <Label htmlFor="target-plan">Target plan</Label>
              <select
                id="target-plan"
                className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                value={targetPlanId}
                onChange={(e) => setTargetPlanId(e.target.value)}
              >
                <option value="">Select a plan…</option>
                {summary.availablePlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}{p.isFixture ? ' (fixture)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <Button variant="outline" disabled={busy || !targetPlanId || !!pending} onClick={() => requestChange('upgrade')}>
              Request upgrade
            </Button>
            <Button variant="outline" disabled={busy || !targetPlanId || !!pending} onClick={() => requestChange('downgrade')}>
              Request downgrade
            </Button>
          </div>
          <div>
            <Label htmlFor="note">Note for the reviewer (optional)</Label>
            <Input id="note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Why is this change needed?" />
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
            <p className="flex items-center gap-1 text-xs text-muted-foreground">
              <Info className="h-3.5 w-3.5" /> Plan changes take effect only after platform review and apply.
            </p>
            <Button variant="ghost" size="sm" className="text-red-400 hover:text-red-300" disabled={busy || !!pending} onClick={() => requestChange('cancel')}>
              <Send className="mr-1 h-4 w-4" /> Request cancellation
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
