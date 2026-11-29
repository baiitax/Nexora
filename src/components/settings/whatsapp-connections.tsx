'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import {
  Loader2,
  RadioTower,
  RefreshCw,
  ChevronRight,
  CircleCheck,
  CircleAlert,
  CircleDashed,
  CircleOff,
  type LucideIcon,
} from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';
import type {
  WhatsAppConnectionSafe,
  WhatsAppConnectionHealth,
} from '@/types';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { SettingsPanelHead } from './settings-panel-head';

/**
 * Phase 02 — WhatsApp channels overview (settings → Channels).
 *
 * Read-only operator view over the multi-connection model: every
 * connection row visible to org members through the member-safe view
 * (`whatsapp_connections_safe` — no ciphertext, no secrets), plus the
 * latest recorded health snapshot when one exists. Connecting,
 * rotating tokens and (un)registering numbers still happen in the
 * WhatsApp tab / Meta onboarding; this page exists so admins can see
 * which numbers exist, which are healthy, and where each thread's
 * traffic is flowing.
 */

type HealthByConnection = Record<string, WhatsAppConnectionHealth>;

const STATUS_STYLE: Record<string, { dot: string; icon: LucideIcon }> = {
  active: { dot: 'bg-emerald-500', icon: CircleCheck },
  degraded: { dot: 'bg-amber-500', icon: CircleAlert },
  pending: { dot: 'bg-sky-500', icon: CircleDashed },
  connecting: { dot: 'bg-sky-500', icon: CircleDashed },
  draft: { dot: 'bg-muted-foreground', icon: CircleDashed },
  reauthorization_required: { dot: 'bg-orange-500', icon: CircleAlert },
  disconnected: { dot: 'bg-red-500', icon: CircleOff },
  failed: { dot: 'bg-red-500', icon: CircleOff },
};

function statusDot(status: string): string {
  return STATUS_STYLE[status]?.dot ?? 'bg-muted-foreground';
}

export function WhatsAppConnections() {
  const t = useTranslations('Settings.channels');
  const locale = useLocale();
  const { accountId } = useAuth();

  const [connections, setConnections] = useState<WhatsAppConnectionSafe[] | null>(null);
  const [health, setHealth] = useState<HealthByConnection>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Note: this callback performs NO synchronous setState — every state
  // write happens after an await, so the mount effect may call it
  // directly (react-hooks/set-state-in-effect). Callers that want the
  // spinner back on (refresh button, retry after failure) set it in
  // their own event handlers first.
  const load = useCallback(async () => {
    if (!accountId) return;
    const supabase = createClient();
    const [connRes, healthRes] = await Promise.all([
      supabase
        .from('whatsapp_connections_safe')
        .select('*')
        .eq('account_id', accountId)
        .order('created_at', { ascending: true }),
      // Health rows are a snapshot per connection; one round-trip each
      // is fine at channel counts (a workspace rarely has > ~20 numbers).
      supabase
        .from('whatsapp_connection_health')
        .select('*')
        .eq('account_id', accountId),
    ]);
    if (connRes.error) {
      console.error('[channels] load failed:', connRes.error.message);
      setFailed(true);
      setLoading(false);
      return;
    }
    const rows = (connRes.data ?? []) as WhatsAppConnectionSafe[];
    setConnections(rows);
    setSelectedId((prev) => prev ?? rows[0]?.id ?? null);
    if (!healthRes.error && healthRes.data) {
      const map: HealthByConnection = {};
      for (const row of healthRes.data as WhatsAppConnectionHealth[]) {
        map[row.connection_id] = row;
      }
      setHealth(map);
    }
    setLoading(false);
  }, [accountId]);

  // accountId is undefined until the auth profile resolves, and
  // load() bails early on it — no separate profileLoading branch needed.
  // Deferred to a task so the effect body never sets state synchronously
  // (react-hooks/set-state-in-effect).
  useEffect(() => {
    const id = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(id);
  }, [load]);

  const fmtDate = useCallback(
    (iso: string | null) =>
      iso
        ? new Date(iso).toLocaleString(locale === 'ko' ? 'ko-KR' : locale, {
            dateStyle: 'medium',
            timeStyle: 'short',
          })
        : t('never'),
    [locale, t],
  );

  const selected = useMemo(
    () => connections?.find((c) => c.id === selectedId) ?? null,
    [connections, selectedId],
  );
  const selectedHealth = selected ? (health[selected.id] ?? null) : null;

  return (
    <section className="max-w-4xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t('title')}
        description={t('description')}
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setLoading(true);
              setFailed(false);
              void load();
            }}
            disabled={loading}
            aria-label={t('loading')}
          >
            {loading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <RefreshCw className="size-4" />
            )}
          </Button>
        }
      />

      {loading && connections === null ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="mr-2 size-5 animate-spin" />
          {t('loading')}
        </div>
      ) : failed ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive">
              <CircleAlert className="size-4" />
              {t('loadFailed')}
            </CardTitle>
            <CardDescription>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => {
                  setLoading(true);
                  setFailed(false);
                  void load();
                }}
              >
                <RefreshCw className="mr-2 size-4" />
                {t('loading')}
              </Button>
            </CardDescription>
          </CardHeader>
        </Card>
      ) : !connections || connections.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <RadioTower className="size-4 text-primary" />
              {t('empty')}
            </CardTitle>
            <CardDescription>{t('emptyHint')}</CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          {/* ---- channel list ---- */}
          <ul className="space-y-2" aria-label={t('title')}>
            {connections.map((conn) => {
              const active = conn.id === selectedId;
              return (
                <li key={conn.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(conn.id)}
                    aria-pressed={active}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors',
                      active
                        ? 'border-primary/50 bg-primary/5'
                        : 'border-border bg-card hover:border-primary/30 hover:bg-muted/40',
                    )}
                  >
                    <span
                      className={cn('size-2.5 shrink-0 rounded-full', statusDot(conn.status))}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {conn.label}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {conn.display_phone_number ?? conn.phone_number_id}
                        {conn.verified_name ? ` · ${conn.verified_name}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      {conn.status}
                    </span>
                    <ChevronRight
                      className={cn(
                        'size-4 shrink-0 text-muted-foreground transition-transform',
                        active && 'translate-x-0.5 text-primary',
                      )}
                    />
                  </button>
                </li>
              );
            })}
          </ul>

          {/* ---- channel detail ---- */}
          <div className="space-y-4">
            {selected ? (
              <>
                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="flex items-center justify-between gap-2 text-base">
                      <span className="truncate">{selected.label}</span>
                      <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                        <span className={cn('size-2 rounded-full', statusDot(selected.status))} />
                        {selected.status}
                      </span>
                    </CardTitle>
                    <CardDescription className="break-all font-mono text-[11px]">
                      {selected.id}
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
                      <DetailRow label={t('phone')} value={selected.display_phone_number ?? '—'} />
                      <DetailRow label={t('phoneNumberId')} value={selected.phone_number_id} mono />
                      <DetailRow label={t('waba')} value={selected.waba_id} mono />
                      <DetailRow label={t('verifiedName')} value={selected.verified_name ?? '—'} />
                      <DetailRow label={t('registered')} value={fmtDate(selected.registered_at)} />
                      <DetailRow label={t('subscribed')} value={fmtDate(selected.subscribed_apps_at)} />
                      <DetailRow
                        label={t('tokenExpires')}
                        value={selected.token_expires_at ? fmtDate(selected.token_expires_at) : t('never')}
                      />
                      <DetailRow label={t('failures')} value={String(selected.consecutive_failures)} />
                      <DetailRow label={t('mirrorMedia')} value={selected.mirror_inbound_media ? t('yes') : t('no')} />
                      <DetailRow label={t('updated')} value={fmtDate(selected.updated_at)} />
                      <DetailRow label={t('created')} value={fmtDate(selected.created_at)} />
                    </dl>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-3">
                    <CardTitle className="text-base">{t('healthHeading')}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {selectedHealth ? (
                      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
                        <DetailRow label={t('healthState')} value={selectedHealth.state} />
                        <DetailRow label={t('healthChecked')} value={fmtDate(selectedHealth.checked_at)} />
                        <DetailRow
                          label={t('healthLatency')}
                          value={selectedHealth.latency_ms != null ? `${selectedHealth.latency_ms} ms` : '—'}
                        />
                        <DetailRow label={t('healthQuality')} value={selectedHealth.quality_rating ?? '—'} />
                        <DetailRow label={t('healthLimit')} value={selectedHealth.messaging_limit ?? '—'} />
                        {selectedHealth.last_error ? (
                          <div className="sm:col-span-2">
                            <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                              last_error
                            </dt>
                            <dd className="mt-0.5 break-words text-xs text-destructive">
                              {selectedHealth.last_error}
                            </dd>
                          </div>
                        ) : null}
                      </dl>
                    ) : (
                      <p className="text-sm text-muted-foreground">{t('notChecked')}</p>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : (
              <Card>
                <CardContent className="py-10 text-center text-sm text-muted-foreground">
                  {t('selectPrompt')}
                </CardContent>
              </Card>
            )}
            <p className="px-1 text-[11px] leading-snug text-muted-foreground">{t('readOnlyNote')}</p>
          </div>
        </div>
      )}
    </section>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd
        className={cn(
          'mt-0.5 truncate text-foreground',
          mono && 'font-mono text-xs',
        )}
        title={value}
      >
        {value}
      </dd>
    </div>
  );
}
