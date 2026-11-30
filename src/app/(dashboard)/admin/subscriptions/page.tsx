'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Loader2 } from 'lucide-react';

import { AdminGate } from '@/components/admin/admin-gate';
import { AdminNav } from '@/components/admin/admin-nav';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

interface AdminSubscription {
  id: string;
  account_id: string;
  accountName: string | null;
  status: string;
  payment_status: string;
  source: string;
  trial_ends_at: string | null;
  current_period_end: string;
  cancel_at_period_end: boolean;
  created_at: string;
  plan: { id: string; key: string; name: string; is_fixture: boolean } | null;
}

export default function AdminSubscriptionsPage() {
  return (
    <AdminGate>
      <AdminNav />
      <Suspense fallback={null}>
        <Subscriptions />
      </Suspense>
    </AdminGate>
  );
}

const STATUSES = ['', 'trialing', 'active', 'past_due', 'grace', 'suspended', 'canceled', 'expired'];

function Subscriptions() {
  const searchParams = useSearchParams();
  const [rows, setRows] = useState<AdminSubscription[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState(searchParams.get('status') ?? '');

  const load = useCallback(() => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    fetch(`/api/admin/subscriptions${qs}`)
      .then(async (r) => {
        if (!r.ok) throw new Error('Failed to load subscriptions');
        return r.json();
      })
      .then((d) => setRows(d.subscriptions))
      .catch((e) => setError(e.message));
  }, [status]);

  useEffect(load, [load]);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight">Subscriptions</h1>
        <select
          aria-label="Filter by status"
          className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s === '' ? 'All statuses' : s}
            </option>
          ))}
        </select>
      </div>
      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}
      {!rows ? (
        <div className="flex h-32 items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : rows.length === 0 ? (
        <p className="mt-6 text-sm text-muted-foreground">
          No subscriptions yet{status ? ` with status “${status}”` : ''}. Existing orgs hold no
          subscription until one is assigned (see docs/phase-03 — that is a commercial decision,
          not an oversight).
        </p>
      ) : (
        <Table className="mt-4">
          <TableHeader>
            <TableRow>
              <TableHead>Organization</TableHead>
              <TableHead>Plan</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Period ends</TableHead>
              <TableHead>Source</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <Link href={`/admin/subscriptions/${row.id}`} className="font-medium text-primary hover:underline">
                    {row.accountName ?? row.account_id.slice(0, 8)}
                  </Link>
                  {row.cancel_at_period_end && (
                    <Badge variant="outline" className="ml-2">cancels at period end</Badge>
                  )}
                </TableCell>
                <TableCell>
                  {row.plan?.name ?? '—'}
                  {row.plan?.is_fixture && <Badge variant="outline" className="ml-2">fixture</Badge>}
                </TableCell>
                <TableCell>
                  <Badge variant={row.status === 'active' ? 'default' : 'secondary'}>{row.status}</Badge>
                </TableCell>
                <TableCell className="text-xs text-muted-foreground">
                  {new Date(row.current_period_end).toLocaleDateString()}
                </TableCell>
                <TableCell className="text-xs">{row.source}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
