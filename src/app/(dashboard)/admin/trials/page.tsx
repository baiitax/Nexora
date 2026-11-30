'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, PlayCircle } from 'lucide-react';

import { AdminGate } from '@/components/admin/admin-gate';
import { AdminNav } from '@/components/admin/admin-nav';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

interface TrialPolicy {
  id: string;
  key: string;
  name: string;
  plan_id: string;
  trial_days: number;
  status: string;
  is_default: boolean;
  is_fixture: boolean;
}
interface TrialRow {
  id: string;
  account_id: string;
  trial_policy_id: string;
  started_at: string;
  ends_at: string;
  outcome: string;
}

export default function AdminTrialsPage() {
  return (
    <AdminGate>
      <AdminNav />
      <Trials />
    </AdminGate>
  );
}

function Trials() {
  const [policies, setPolicies] = useState<TrialPolicy[] | null>(null);
  const [history, setHistory] = useState<TrialRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetch('/api/admin/trials')
      .then(async (r) => {
        if (!r.ok) throw new Error('Failed to load trials');
        return r.json();
      })
      .then((d) => {
        setPolicies(d.policies);
        setHistory(d.history ?? []);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(load, [load]);

  const sweep = async () => {
    setBusy(true);
    setNotice(null);
    const res = await fetch('/api/admin/trials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sweep' }),
    });
    setBusy(false);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? 'Sweep failed');
      return;
    }
    setNotice(`Sweep complete — ${d.expired} trial(s) expired.`);
    load();
  };

  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (!policies) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Trials</h1>
        <Button variant="outline" size="sm" disabled={busy} onClick={sweep}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <PlayCircle className="mr-1 h-4 w-4" />}
          Run expired-trial sweep now
        </Button>
      </div>
      {notice && <p className="mt-2 text-sm text-emerald-400">{notice}</p>}
      <p className="mt-1 text-xs text-muted-foreground">
        In production the sweep runs on a schedule via /api/saas/cron/sweep-trials (x-cron-secret).
        Manual runs here are for operators and are safe to repeat (idempotent).
      </p>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">Trial policies</CardTitle>
          <CardDescription>Fixture policy ships by default; commercial policies are an operator decision.</CardDescription>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Key</TableHead>
                <TableHead>Days</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Default</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {policies.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>
                    <span className="font-mono text-xs">{p.key}</span>
                    {p.is_fixture && <Badge variant="outline" className="ml-2">fixture</Badge>}
                  </TableCell>
                  <TableCell>{p.trial_days}</TableCell>
                  <TableCell><Badge variant={p.status === 'active' ? 'default' : 'secondary'}>{p.status}</Badge></TableCell>
                  <TableCell>{p.is_default ? 'yes' : ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base">Recent trial history</CardTitle>
        </CardHeader>
        <CardContent className="max-h-96 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Organization</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Ends</TableHead>
                <TableHead>Outcome</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.map((h) => (
                <TableRow key={h.id}>
                  <TableCell className="font-mono text-xs">{h.account_id.slice(0, 8)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(h.started_at).toLocaleDateString()}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(h.ends_at).toLocaleDateString()}
                  </TableCell>
                  <TableCell><Badge variant={h.outcome === 'active' ? 'default' : 'secondary'}>{h.outcome}</Badge></TableCell>
                </TableRow>
              ))}
              {history.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-xs text-muted-foreground">
                    No trials recorded yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
