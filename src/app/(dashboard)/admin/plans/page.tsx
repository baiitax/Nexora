'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Plus, Save, Info } from 'lucide-react';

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

interface Plan {
  id: string;
  key: string;
  name: string;
  description: string;
  status: 'draft' | 'active' | 'retired';
  is_fixture: boolean;
  sort_order: number;
}
interface Price {
  id: string;
  plan_id: string;
  currency: string;
  interval: string;
  amount_minor: number;
  status: string;
}
interface PlanEntitlement {
  plan_id: string;
  entitlement_key: string;
  value: { limit?: number | null; enabled?: boolean };
}
interface Definition {
  key: string;
  kind: 'limit' | 'capability';
  unit: string | null;
  name: string;
  description: string;
}

export default function AdminPlansPage() {
  return (
    <AdminGate>
      <AdminNav />
      <Plans />
    </AdminGate>
  );
}

function formatPrice(p: Price) {
  const amount = (p.amount_minor / 100).toFixed(2);
  return `${p.currency} ${amount}/${p.interval === 'month' ? 'mo' : 'yr'} (${p.status})`;
}

function formatValue(def: Definition | undefined, v: PlanEntitlement['value'] | undefined) {
  if (!v) return '—';
  if (def?.kind === 'capability') return v.enabled ? 'included' : 'excluded';
  if (v.limit === null) return 'unlimited';
  if (typeof v.limit === 'number') return String(v.limit);
  return '—';
}

function Plans() {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [prices, setPrices] = useState<Price[]>([]);
  const [planEntitlements, setPlanEntitlements] = useState<PlanEntitlement[]>([]);
  const [definitions, setDefinitions] = useState<Definition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [editValues, setEditValues] = useState<Record<string, string>>({});
  const [newPlan, setNewPlan] = useState({ key: '', name: '', description: '' });
  const [newPrice, setNewPrice] = useState({ currency: 'USD', interval: 'month', amount: '0' });

  const load = useCallback(() => {
    fetch('/api/admin/plans')
      .then(async (r) => {
        if (!r.ok) throw new Error('Failed to load catalogue');
        return r.json();
      })
      .then((d) => {
        setPlans(d.plans);
        setPrices(d.prices);
        setPlanEntitlements(d.planEntitlements);
        setDefinitions(d.definitions);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(load, [load]);

  const defByKey = useMemo(
    () => new Map(definitions.map((d) => [d.key, d])),
    [definitions],
  );
  const selected = plans?.find((p) => p.id === selectedId) ?? null;
  const pricesFor = (planId: string) => prices.filter((p) => p.plan_id === planId);
  const valueFor = (planId: string, key: string) =>
    planEntitlements.find((e) => e.plan_id === planId && e.entitlement_key === key)?.value;

  const saveValue = async (planId: string, key: string, raw: string) => {
    const def = defByKey.get(key);
    if (!def) return;
    let value: unknown;
    if (def.kind === 'capability') {
      value = { enabled: raw === 'true' };
    } else if (raw.trim().toLowerCase() === 'unlimited') {
      value = { limit: null };
    } else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        setError(`Invalid limit for ${key}: enter a non-negative integer or "unlimited"`);
        return;
      }
      value = { limit: n };
    }
    setSaving(key);
    const res = await fetch(`/api/admin/plans/${planId}/entitlements`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, value }),
    });
    setSaving(null);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? 'Save failed');
      return;
    }
    setEditValues((prev) => {
      const next = { ...prev };
      delete next[`${planId}:${key}`];
      return next;
    });
    load();
  };

  const createPlan = async () => {
    const res = await fetch('/api/admin/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newPlan),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? 'Create failed');
      return;
    }
    setNewPlan({ key: '', name: '', description: '' });
    load();
  };

  const setStatus = async (planId: string, status: string) => {
    await fetch(`/api/admin/plans/${planId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    load();
  };

  const addPrice = async (planId: string) => {
    const amountMinor = Math.round(Number(newPrice.amount) * 100);
    if (!Number.isFinite(amountMinor) || amountMinor < 0) {
      setError('Price must be a non-negative amount');
      return;
    }
    const res = await fetch(`/api/admin/plans/${planId}/prices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: newPrice.currency, interval: newPrice.interval, amountMinor, activate: true }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? 'Price creation failed');
      return;
    }
    load();
  };

  if (error) {
    return <p className="mb-4 text-sm text-red-400">{error}</p>;
  }
  if (!plans) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,380px)]">
      <div>
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-bold tracking-tight">Plan catalogue</h1>
        </div>
        <p className="mt-1 flex items-start gap-1 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Seeded plans are fixtures (zero-amount, is_fixture). Replace them with an approved
          commercial catalog before sale — this screen is the tool for that replacement.
        </p>

        <Table className="mt-4">
          <TableHeader>
            <TableRow>
              <TableHead>Plan</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Prices</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {plans.map((plan) => (
              <TableRow
                key={plan.id}
                className="cursor-pointer"
                onClick={() => setSelectedId(plan.id)}
              >
                <TableCell>
                  <div className="font-medium">{plan.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {plan.key}
                    {plan.is_fixture && (
                      <Badge variant="outline" className="ml-2">fixture</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant={plan.status === 'active' ? 'default' : 'secondary'}>
                    {plan.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-xs">
                  {pricesFor(plan.id).map((p) => (
                    <div key={p.id}>{formatPrice(p)}</div>
                  ))}
                  {pricesFor(plan.id).length === 0 && <span className="text-muted-foreground">none</span>}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>

        <Card className="mt-6">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Plus className="h-4 w-4" /> New draft plan
            </CardTitle>
            <CardDescription>Creates a draft only — publish it explicitly after review.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-end gap-2">
            <div>
              <Label htmlFor="np-key">Key</Label>
              <Input id="np-key" value={newPlan.key} onChange={(e) => setNewPlan({ ...newPlan, key: e.target.value })} placeholder="fixture_…" className="w-40" />
            </div>
            <div>
              <Label htmlFor="np-name">Name</Label>
              <Input id="np-name" value={newPlan.name} onChange={(e) => setNewPlan({ ...newPlan, name: e.target.value })} className="w-40" />
            </div>
            <div className="min-w-48 flex-1">
              <Label htmlFor="np-desc">Description</Label>
              <Input id="np-desc" value={newPlan.description} onChange={(e) => setNewPlan({ ...newPlan, description: e.target.value })} />
            </div>
            <Button variant="outline" size="sm" onClick={createPlan} disabled={!newPlan.key || !newPlan.name}>
              Create draft
            </Button>
          </CardContent>
        </Card>
      </div>

      <div>
        {selected ? (
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-lg">{selected.name}</CardTitle>
                <div className="flex gap-1">
                  {(['draft', 'active', 'retired'] as const).map((s) => (
                    <Button
                      key={s}
                      size="sm"
                      variant={selected.status === s ? 'default' : 'outline'}
                      onClick={() => setStatus(selected.id, s)}
                    >
                      {s}
                    </Button>
                  ))}
                </div>
              </div>
              <CardDescription>{selected.description}</CardDescription>
            </CardHeader>
            <CardContent>
              <h3 className="text-sm font-semibold">Entitlements</h3>
              <div className="mt-2 flex flex-col gap-1.5">
                {definitions.map((def) => {
                  const current = valueFor(selected.id, def.key);
                  const editKey = `${selected.id}:${def.key}`;
                  const editing = editValues[editKey];
                  const display = formatValue(def, current);
                  return (
                    <div key={def.key} className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5">
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium">{def.key}</div>
                        <div className="text-[10px] text-muted-foreground">{def.description}</div>
                      </div>
                      {def.kind === 'capability' ? (
                        <select
                          className="rounded-md border border-input bg-background px-2 py-1 text-xs"
                          value={String(current?.enabled ?? false)}
                          onChange={(e) => saveValue(selected.id, def.key, e.target.value)}
                        >
                          <option value="true">included</option>
                          <option value="false">excluded</option>
                        </select>
                      ) : (
                        <div className="flex items-center gap-1">
                          <Input
                            className="h-7 w-24 text-xs"
                            defaultValue={display === '—' ? '' : display}
                            key={`${editKey}:${display}`}
                            onChange={(e) =>
                              setEditValues((prev) => ({ ...prev, [editKey]: e.target.value }))
                            }
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 w-7 p-0"
                            disabled={saving === def.key || editing === undefined}
                            onClick={() => saveValue(selected.id, def.key, editing ?? display)}
                          >
                            {saving === def.key ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Save className="h-3.5 w-3.5" />
                            )}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <h3 className="mt-4 text-sm font-semibold">Add price</h3>
              <div className="mt-2 flex items-end gap-2">
                <div>
                  <Label htmlFor="pr-cur">Currency</Label>
                  <Input id="pr-cur" className="w-20" value={newPrice.currency} onChange={(e) => setNewPrice({ ...newPrice, currency: e.target.value })} />
                </div>
                <div>
                  <Label htmlFor="pr-int">Interval</Label>
                  <select
                    id="pr-int"
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                    value={newPrice.interval}
                    onChange={(e) => setNewPrice({ ...newPrice, interval: e.target.value })}
                  >
                    <option value="month">month</option>
                    <option value="year">year</option>
                  </select>
                </div>
                <div>
                  <Label htmlFor="pr-amt">Amount (major)</Label>
                  <Input id="pr-amt" className="w-28" value={newPrice.amount} onChange={(e) => setNewPrice({ ...newPrice, amount: e.target.value })} />
                </div>
                <Button size="sm" variant="outline" onClick={() => addPrice(selected.id)}>
                  Add
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardDescription>Select a plan to edit its status, entitlements and prices.</CardDescription>
            </CardHeader>
          </Card>
        )}
      </div>
    </div>
  );
}
