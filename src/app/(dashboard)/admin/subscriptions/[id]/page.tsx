'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Loader2, RotateCcw, Ban, PauseCircle, PlayCircle } from 'lucide-react';

import { AdminGate } from '@/components/admin/admin-gate';
import { AdminNav } from '@/components/admin/admin-nav';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

export default function AdminSubscriptionDetailPage() {
  return (
    <AdminGate>
      <AdminNav />
      <SubscriptionDetail />
    </AdminGate>
  );
}

interface Detail {
  subscription: {
    id: string;
    account_id: string;
    status: string;
    payment_status: string;
    source: string;
    trial_ends_at: string | null;
    current_period_start: string;
    current_period_end: string;
    cancel_at_period_end: boolean;
    metadata: Record<string, unknown>;
    created_at: string;
  };
  plan: { id: string; key: string; name: string; is_fixture: boolean } | null;
  account: { id: string; name: string } | null;
  history: {
    id: string;
    from_status: string | null;
    to_status: string;
    reason: string;
    actor_kind: string;
    created_at: string;
  }[];
  overrides: {
    id: string;
    entitlement_key: string;
    value: unknown;
    reason: string;
    expires_at: string | null;
    revoked_at: string | null;
    created_at: string;
  }[];
  counters: {
    entitlement_key: string;
    period_start: string;
    quantity: number;
  }[];
}

const TRANSITIONS: Record<string, { to: string; label: string; icon: typeof Ban; destructive?: boolean }[]> = {
  trialing: [
    { to: 'active', label: 'Activate', icon: PlayCircle },
    { to: 'expired', label: 'Expire', icon: Ban },
    { to: 'canceled', label: 'Cancel', icon: Ban, destructive: true },
  ],
  active: [
    { to: 'past_due', label: 'Mark past due', icon: PauseCircle },
    { to: 'grace', label: 'Grace period', icon: PauseCircle },
    { to: 'suspended', label: 'Suspend', icon: Ban, destructive: true },
    { to: 'canceled', label: 'Cancel', icon: Ban, destructive: true },
  ],
  past_due: [
    { to: 'active', label: 'Recover', icon: PlayCircle },
    { to: 'grace', label: 'Grace period', icon: PauseCircle },
    { to: 'suspended', label: 'Suspend', icon: Ban, destructive: true },
    { to: 'canceled', label: 'Cancel', icon: Ban, destructive: true },
  ],
  grace: [
    { to: 'active', label: 'Recover', icon: PlayCircle },
    { to: 'suspended', label: 'Suspend', icon: Ban, destructive: true },
    { to: 'canceled', label: 'Cancel', icon: Ban, destructive: true },
  ],
  suspended: [
    { to: 'active', label: 'Reactivate', icon: PlayCircle },
    { to: 'canceled', label: 'Cancel', icon: Ban, destructive: true },
  ],
  canceled: [{ to: 'active', label: 'Reactivate', icon: PlayCircle }],
  expired: [
    { to: 'active', label: 'Reactivate', icon: PlayCircle },
    { to: 'trialing', label: 'Re-trial', icon: RotateCcw },
  ],
};

function SubscriptionDetail() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ovrKey, setOvrKey] = useState('');
  const [ovrKind, setOvrKind] = useState<'limit' | 'capability'>('limit');
  const [ovrValue, setOvrValue] = useState('');
  const [ovrReason, setOvrReason] = useState('');

  const load = useCallback(() => {
    fetch(`/api/admin/subscriptions/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error('Failed to load subscription');
        return r.json();
      })
      .then(setDetail)
      .catch((e) => setError(e.message));
  }, [id]);

  useEffect(load, [load]);

  const transition = async (to: string) => {
    const reason = window.prompt(`Reason for transition to "${to}" (recorded in the audit log):`);
    if (!reason) return;
    setBusy(true);
    const res = await fetch(`/api/admin/subscriptions/${id}/transition`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toStatus: to, reason }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? 'Transition rejected');
      return;
    }
    setError(null);
    load();
  };

  const createOverride = async () => {
    let value: unknown;
    if (ovrKind === 'capability') {
      value = { enabled: ovrValue.trim().toLowerCase() === 'true' };
    } else if (ovrValue.trim().toLowerCase() === 'unlimited') {
      value = { limit: null };
    } else {
      const n = Number(ovrValue);
      if (!Number.isInteger(n) || n < 0) {
        setError('Override limit must be a non-negative integer or "unlimited"');
        return;
      }
      value = { limit: n };
    }
    setBusy(true);
    const res = await fetch(`/api/admin/subscriptions/${id}/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: ovrKey.trim(), value, reason: ovrReason.trim() }),
    });
    setBusy(false);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? 'Override rejected');
      return;
    }
    setOvrKey('');
    setOvrValue('');
    setOvrReason('');
    setError(null);
    load();
  };

  const revokeOverride = async (overrideId: string) => {
    setBusy(true);
    await fetch(`/api/admin/overrides/${overrideId}`, { method: 'DELETE' });
    setBusy(false);
    load();
  };

  if (error && !detail) return <p className="text-sm text-red-400">{error}</p>;
  if (!detail) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const sub = detail.subscription;
  const activeOverrides = detail.overrides.filter((o) => !o.revoked_at);

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,420px)]">
      <div>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold tracking-tight">
            {detail.account?.name ?? sub.account_id.slice(0, 8)}
          </h1>
          <Badge variant={sub.status === 'active' ? 'default' : 'secondary'}>{sub.status}</Badge>
          <Badge variant="outline">{sub.source}</Badge>
          {detail.plan?.is_fixture && <Badge variant="outline">fixture plan</Badge>}
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Plan: {detail.plan?.name ?? '—'} ({detail.plan?.key}) · Period {new Date(sub.current_period_start).toLocaleDateString()} → {new Date(sub.current_period_end).toLocaleDateString()}
          {sub.trial_ends_at && <> · Trial ends {new Date(sub.trial_ends_at).toLocaleDateString()}</>}
          {' '}· Payment: {sub.payment_status} (unconfigured — Phase 04)
        </p>
        {error && <p className="mt-2 text-sm text-red-400">{error}</p>}

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">Lifecycle transitions</CardTitle>
            <CardDescription>Legal moves only — enforced by the DB, audited on every call.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {(TRANSITIONS[sub.status] ?? []).map((t) => (
              <Button
                key={t.to}
                variant={t.destructive ? 'destructive' : 'outline'}
                size="sm"
                disabled={busy}
                onClick={() => transition(t.to)}
              >
                <t.icon className="mr-1 h-4 w-4" /> {t.label}
              </Button>
            ))}
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">Lifecycle audit</CardTitle>
          </CardHeader>
          <CardContent className="max-h-72 overflow-y-auto">
            <ol className="flex flex-col gap-1.5 text-xs">
              {detail.history.map((h) => (
                <li key={h.id} className="rounded-md border border-border px-2 py-1.5">
                  <span className="font-mono text-muted-foreground">
                    {new Date(h.created_at).toLocaleString()}
                  </span>{' '}
                  <span className="font-medium">
                    {h.from_status ?? '∅'} → {h.to_status}
                  </span>{' '}
                  <span className="text-muted-foreground">· {h.actor_kind} · {h.reason}</span>
                </li>
              ))}
              {detail.history.length === 0 && <li className="text-muted-foreground">No history yet.</li>}
            </ol>
          </CardContent>
        </Card>
      </div>

      <div>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Entitlement overrides</CardTitle>
            <CardDescription>Active overrides beat plan values. One active override per entitlement.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col gap-1.5 text-xs">
              {activeOverrides.map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5">
                  <span className="min-w-0">
                    <span className="font-mono">{o.entitlement_key}</span> ={' '}
                    <span className="font-medium">{JSON.stringify(o.value)}</span>
                    <br />
                    <span className="text-muted-foreground">{o.reason}</span>
                  </span>
                  <Button size="sm" variant="ghost" className="h-7 shrink-0" disabled={busy} onClick={() => revokeOverride(o.id)}>
                    Revoke
                  </Button>
                </li>
              ))}
              {activeOverrides.length === 0 && (
                <li className="text-muted-foreground">No active overrides.</li>
              )}
            </ul>

            <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
              <div className="flex gap-2">
                <div className="flex-1">
                  <Label htmlFor="ovr-key">Entitlement key</Label>
                  <Input id="ovr-key" className="h-8 text-xs" placeholder="messages.outbound.monthly" value={ovrKey} onChange={(e) => setOvrKey(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor="ovr-kind">Kind</Label>
                  <select
                    id="ovr-kind"
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                    value={ovrKind}
                    onChange={(e) => setOvrKind(e.target.value as 'limit' | 'capability')}
                  >
                    <option value="limit">limit</option>
                    <option value="capability">capability</option>
                  </select>
                </div>
              </div>
              <div className="flex gap-2">
                <div className="flex-1">
                  <Label htmlFor="ovr-value">Value ({ovrKind === 'limit' ? 'int or "unlimited"' : 'true|false'})</Label>
                  <Input id="ovr-value" className="h-8 text-xs" value={ovrValue} onChange={(e) => setOvrValue(e.target.value)} />
                </div>
                <div className="flex-1">
                  <Label htmlFor="ovr-reason">Reason (required)</Label>
                  <Input id="ovr-reason" className="h-8 text-xs" value={ovrReason} onChange={(e) => setOvrReason(e.target.value)} />
                </div>
                <div className="self-end">
                  <Button size="sm" variant="outline" disabled={busy || !ovrKey || !ovrValue || !ovrReason} onClick={createOverride}>
                    Add
                  </Button>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="mt-4">
          <CardHeader>
            <CardTitle className="text-base">Usage counters (month)</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Entitlement</TableHead>
                  <TableHead>Period</TableHead>
                  <TableHead className="text-right">Quantity</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.counters.map((c, i) => (
                  <TableRow key={i}>
                    <TableCell className="font-mono text-xs">{c.entitlement_key}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {new Date(c.period_start).toISOString().slice(0, 7)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">{c.quantity}</TableCell>
                  </TableRow>
                ))}
                {detail.counters.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={3} className="text-xs text-muted-foreground">
                      No metered usage yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
