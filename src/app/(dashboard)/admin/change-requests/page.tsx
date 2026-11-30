'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Check, X } from 'lucide-react';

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

interface PendingRequest {
  id: string;
  account_id: string;
  accountName: string | null;
  request_type: string;
  target_plan_id: string | null;
  targetPlan: { id: string; key: string; name: string } | null;
  request_note: string | null;
  requested_by: string;
  created_at: string;
}

export default function AdminChangeRequestsPage() {
  return (
    <AdminGate>
      <AdminNav />
      <ChangeRequests />
    </AdminGate>
  );
}

function ChangeRequests() {
  const [pending, setPending] = useState<PendingRequest[] | null>(null);
  const [recent, setRecent] = useState<{ id: string; request_type: string; status: string; review_note: string | null; reviewed_at: string | null }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch('/api/admin/change-requests')
      .then(async (r) => {
        if (!r.ok) throw new Error('Failed to load queue');
        return r.json();
      })
      .then((d) => {
        setPending(d.pending);
        setRecent(d.recent ?? []);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);

  useEffect(load, [load]);

  const apply = async (id: string) => {
    setBusy(id);
    const res = await fetch(`/api/admin/change-requests/${id}/apply`, { method: 'POST' });
    setBusy(null);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? 'Apply failed');
      return;
    }
    load();
  };

  const reject = async (id: string) => {
    const reviewNote = window.prompt('Reason for rejection (recorded):');
    if (!reviewNote) return;
    setBusy(id);
    const res = await fetch(`/api/admin/change-requests/${id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewNote }),
    });
    setBusy(null);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? 'Reject failed');
      return;
    }
    load();
  };

  if (!pending) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Change requests</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Org-admin requests awaiting platform review. Applying executes the plan change / cancellation
        and writes the audit trail atomically. No money moves in Phase 03.
      </p>
      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}

      <Table className="mt-4">
        <TableHeader>
          <TableRow>
            <TableHead>Organization</TableHead>
            <TableHead>Request</TableHead>
            <TableHead>Target plan</TableHead>
            <TableHead>Note</TableHead>
            <TableHead>Filed</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {pending.map((r) => (
            <TableRow key={r.id}>
              <TableCell className="font-medium">{r.accountName ?? r.account_id.slice(0, 8)}</TableCell>
              <TableCell><Badge variant="outline">{r.request_type}</Badge></TableCell>
              <TableCell>{r.targetPlan?.name ?? '—'}</TableCell>
              <TableCell className="max-w-56 truncate text-xs text-muted-foreground">{r.request_note ?? '—'}</TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {new Date(r.created_at).toLocaleString()}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex justify-end gap-1">
                  <Button size="sm" variant="outline" disabled={busy === r.id} onClick={() => apply(r.id)}>
                    <Check className="mr-1 h-4 w-4" /> Apply
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy === r.id} onClick={() => reject(r.id)}>
                    <X className="mr-1 h-4 w-4" /> Reject
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
          {pending.length === 0 && (
            <TableRow>
              <TableCell colSpan={6} className="text-sm text-muted-foreground">
                No pending requests.
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="text-base">Recently settled</CardTitle>
          <CardDescription>Last 20 applied / rejected / canceled requests.</CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-1 text-xs">
            {recent.map((r) => (
              <li key={r.id} className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5">
                <Badge variant="secondary">{r.status}</Badge>
                <span className="font-medium">{r.request_type}</span>
                <span className="text-muted-foreground">{r.review_note ?? ''}</span>
                <span className="ml-auto text-muted-foreground">
                  {r.reviewed_at ? new Date(r.reviewed_at).toLocaleString() : ''}
                </span>
              </li>
            ))}
            {recent.length === 0 && <li className="text-muted-foreground">Nothing settled yet.</li>}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
