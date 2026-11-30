'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Loader2, ArrowRight } from 'lucide-react';

import { AdminGate } from '@/components/admin/admin-gate';
import { AdminNav } from '@/components/admin/admin-nav';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

interface Summary {
  inflightSubscriptions: number;
  trialing: number;
  pastDue: number;
  pendingChangeRequests: number;
  fixtureSubscriptions: number;
  activeOverrides: number;
}

export default function AdminOverviewPage() {
  return (
    <AdminGate>
      <AdminNav />
      <Overview />
    </AdminGate>
  );
}

function Overview() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/admin/summary')
      .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error('Failed to load summary'))))
      .then(setSummary)
      .catch((e) => setError(e.message));
  }, []);

  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (!summary) {
    return (
      <div className="flex h-32 items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const stats = [
    { label: 'In-flight subscriptions', value: summary.inflightSubscriptions, href: '/admin/subscriptions' },
    { label: 'Trialing', value: summary.trialing, href: '/admin/subscriptions?status=trialing' },
    { label: 'Past due / grace', value: summary.pastDue, href: '/admin/subscriptions?status=past_due' },
    { label: 'Pending change requests', value: summary.pendingChangeRequests, href: '/admin/change-requests' },
    { label: 'Fixture subscriptions', value: summary.fixtureSubscriptions, href: '/admin/subscriptions' },
    { label: 'Active overrides', value: summary.activeOverrides, href: '/admin/subscriptions' },
  ];

  return (
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Platform administration</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Commercial control plane — plans, subscriptions, entitlements, trials and usage.
        Payments are not handled here (Phase 04).
      </p>

      <div className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-3">
        {stats.map((s) => (
          <Link key={s.label} href={s.href}>
            <Card className="h-full transition-colors hover:border-primary/50">
              <CardHeader>
                <CardDescription>{s.label}</CardDescription>
                <CardTitle className="text-3xl">{s.value}</CardTitle>
              </CardHeader>
            </Card>
          </Link>
        ))}
      </div>

      <div className="mt-6 flex flex-wrap gap-3 text-sm">
        <Link href="/admin/plans" className="inline-flex items-center gap-1 text-primary hover:underline">
          Manage plan catalogue <ArrowRight className="h-4 w-4" />
        </Link>
        <Link href="/admin/change-requests" className="inline-flex items-center gap-1 text-primary hover:underline">
          Review change requests <ArrowRight className="h-4 w-4" />
        </Link>
        <Link href="/admin/trials" className="inline-flex items-center gap-1 text-primary hover:underline">
          Trial policies & sweep <ArrowRight className="h-4 w-4" />
        </Link>
      </div>
    </div>
  );
}
