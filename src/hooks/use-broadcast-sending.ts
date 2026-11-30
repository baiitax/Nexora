'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  BATCH_SEND_ATTEMPTS,
  batchRetryDelayMs,
} from '@/lib/broadcast-retry';
import {
  resolveAudienceContacts,
  type AudienceConfig,
} from '@/lib/broadcast-audience';
import { normalizeKey } from '@/lib/contacts/dedupe';
import {
  acquireWizardDeliveryLease,
  renewWizardDeliveryLease,
  type DeliveryLeaseResult,
} from '@/lib/whatsapp/broadcast-delivery-lease';
import { fetchAllInChunks, fetchAllPages } from '@/lib/supabase/paged-query';
import { BroadcastRecipient, Contact, MessageTemplate } from '@/types';
import { getT } from '@/lib/i18n/translate';

export type {
  AudienceConfig,
  CustomFieldFilter,
  CustomFieldOperator,
} from '@/lib/broadcast-audience';

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
}

/**
 * Thrown when a batch send comes back 403 entitlement_exceeded/limit_reached.
 * Deliberately distinct from lease interruptions: the campaign must NOT be
 * marked sent/failed (remaining recipients stay pending and can be resumed
 * after an upgrade) and the wizard should show the limit message as an error.
 */
export class BroadcastEntitlementExceeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BroadcastEntitlementExceeded';
  }
}

export type BroadcastSendInterruption = 'lease_lost' | 'lease_error';

export interface BroadcastSendOutcome {
  broadcastId: string;
  interruption: BroadcastSendInterruption | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<BroadcastSendOutcome>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 10 per batch + 1 s pause matches the spec
 * and keeps us comfortably under Meta's per-phone-number messaging
 * rate so a large broadcast never trips the upstream limiter.
 *
 * Note this shape when touching `RATE_LIMITS.broadcast`: a campaign is
 * many calls to `/api/whatsapp/broadcast`, not one. A 1 000-recipient
 * send is ~100 calls over several minutes, and a bucket sized for
 * "one call per campaign" throttles most of it away (issue #472).
 */
const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;


function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class DeliveryLeaseInterrupted extends Error {
  constructor(readonly interruption: BroadcastSendInterruption) {
    super(interruption);
  }
}

function heldLeaseOrThrow(result: DeliveryLeaseResult): string {
  if (result.status === 'held') return result.lease;
  if (result.status === 'error') {
    console.error('[broadcast] delivery lease renewal failed:', result.message);
  }
  throw new DeliveryLeaseInterrupted(
    result.status === 'lost' ? 'lease_lost' : 'lease_error',
  );
}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>,
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      return fieldMap[v.value] ?? '';
    }

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[],
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  const rows = await fetchAllInChunks<
    { contact_id: string; custom_field_id: string; value: string | null },
    string
  >(contactIds, (slice, from, to) =>
    supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice)
      .order('id')
      .range(from, to),
  );

  for (const row of rows) {
    const bucket = index.get(row.contact_id) ?? new Map<string, string>();
    bucket.set(row.custom_field_id, row.value ?? '');
    index.set(row.contact_id, bucket);
  }
  return index;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const t = getT('Broadcasts.sending');
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const supabase = createClient();
    return resolveAudienceContacts(supabase, audience, (rows) =>
      upsertCsvContacts(supabase, rows),
    );
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   *
   * Matching is on the normalized number throughout, so it agrees with
   * the account-wide unique index rather than colliding with it.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    if (!accountId) {
      throw new Error(t('notLinkedToAccount'));
    }

    // De-duplicate within the CSV on the NORMALIZED number — the keys
    // the DB's (account_id, phone_normalized) unique index uses.
    const uniqueByKey = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      const key = normalizeKey(row.phone);
      if (key && !uniqueByKey.has(key)) uniqueByKey.set(key, row);
    }
    const keys = [...uniqueByKey.keys()];
    if (keys.length === 0) return [];

    // 1) Create the genuinely-missing contacts through the
    //    entitlement-guarded server import (migration 064 denies
    //    browser INSERTs into contacts). One contacts.max decision
    //    for the whole batch; a 403 aborts the broadcast BEFORE any
    //    send — nothing is written.
    const res = await fetch('/api/contacts/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: keys.map((k) => uniqueByKey.get(k)!),
        canCreateTags: false,
      }),
    });
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      limit?: number | null;
      current?: number;
    } | null;
    if (res.status === 403) {
      throw new Error(
        body?.limit === null
          ? 'Contact capacity reached for this plan. Ask an admin to upgrade before importing contacts.'
          : `Import would exceed the contact limit (${body?.current}/${body?.limit}). Ask an admin to upgrade.`,
      );
    }
    if (!res.ok) {
      throw new Error(t('createCsvContactsFailed', { error: body?.error ?? `HTTP ${res.status}` }));
    }

    // 2) Fetch the now-existing contacts for the CSV keys (they may
    //    predate this call). One chunked SELECT — browsers can still
    //    READ contacts under account-member RLS.
    let contacts: Contact[];
    try {
      contacts = await fetchAllInChunks<Contact, string>(
        keys,
        (slice, from, to) =>
          supabase
            .from('contacts')
            .select('*')
            .eq('account_id', accountId)
            .in('phone_normalized', slice)
            .order('id')
            .range(from, to),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(t('lookupCsvContactsFailed', { error: message }));
    }

    // Preserve input order so analytics roughly matches the CSV order.
    const byKey = new Map<string, Contact>();
    for (const c of contacts) {
      const key = normalizeKey(c.phone ?? '');
      if (key) byKey.set(key, c);
    }
    return keys
      .map((k) => byKey.get(k))
      .filter((c): c is Contact => Boolean(c));
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<BroadcastSendOutcome> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Account check ────────────────────────────────────
      // Campaign creation happens server-side (service role) with
      // enforced entitlements — no session-dependent INSERTs remain
      // on the client. We still need to know there is an account.
      if (!accountId) {
        throw new Error(t('notLinkedToAccount'));
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = await resolveAudience(payload.audience);

      if (contacts.length === 0) {
        throw new Error(t('noContactsForAudience'));
      }

      // ── Step 1b: Pre-flight entitlement check ─────────────────────
      // The Meta-side batches hard-deny over-allowance sends (403), but
      // by then the broadcast row + recipients exist. Check the whole
      // campaign up front so an org out of monthly allowance gets a
      // clean refusal instead of a half-failed campaign.
      const preflight = await fetch(
        `/api/saas/check?key=messages.outbound.monthly&requesting=${contacts.length}`,
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (preflight && preflight.allowed === false) {
        throw new Error(
          preflight.limit === null
            ? 'This organization has no outbound message allowance on its plan. Ask an admin to upgrade.'
            : `Not enough outbound message allowance left this month (${preflight.current}/${preflight.limit} used, ${contacts.length} needed). Ask an admin to upgrade or wait for the monthly reset.`,
        );
      }

      // ── Step 2: Resolve per-recipient template params ────────────
      // Custom values are resolved BEFORE creation so each recipient
      // row can carry its params server-side (migration 038/049).
      // Those params are what makes the campaign resumable
      // server-side (issue #472): the send loop below runs in this
      // browser tab, and if the tab goes away the only record of
      // what {{1}} should be for each contact is that column.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id),
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id),
          ),
        ]),
      );

      // ── Step 3: Create the broadcast through the guarded route ───
      // Server-side enforcement: broadcasts.monthly (campaign unit) +
      // messages.outbound.monthly (recipient count), service-role
      // atomic persist via migration 037/041/049's RPC. Browser
      // INSERTs into broadcasts/broadcast_recipients are denied at
      // the database (migration 064), so a client that skipped this
      // route could not create the campaign anyway.
      setProgress(25);
      const campaignRes = await fetch('/api/broadcasts/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: payload.name || null,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
          },
          recipients: contacts.map((contact) => ({
            contact_id: contact.id,
            template_params: paramsByContact.get(contact.id) ?? [],
          })),
        }),
      });
      const campaignBody = (await campaignRes.json().catch(() => null)) as {
        data?: { broadcast_id?: string; total_recipients?: number };
        error?: string;
        entitlement?: string;
        limit?: number | null;
        current?: number;
      } | null;
      if (campaignRes.status === 403) {
        const entitlement = campaignBody?.entitlement ?? '';
        const limit = campaignBody?.limit;
        const current = campaignBody?.current;
        if (entitlement === 'broadcasts.monthly') {
          throw new Error(
            limit === null
              ? 'This organization cannot create broadcasts on its plan. Ask an admin to upgrade.'
              : `Monthly broadcast allowance reached (${current}/${limit}). Ask an admin to upgrade or wait for the monthly reset.`,
          );
        }
        throw new Error(
          limit === null
            ? 'This organization has no outbound message allowance on its plan. Ask an admin to upgrade.'
            : `Not enough outbound message allowance left this month (${current}/${limit} used, ${contacts.length} needed). Ask an admin to upgrade or wait for the monthly reset.`,
        );
      }
      if (!campaignRes.ok || !campaignBody?.data?.broadcast_id) {
        throw new Error(
          t('createBroadcastFailed', {
            error: campaignBody?.error ?? `HTTP ${campaignRes.status}`,
          }),
        );
      }
      const broadcastId = campaignBody.data.broadcast_id;

      // ── Step 4: Fetch recipients back (joined contact) ────────────
      setProgress(30);
      let recipients: BroadcastRecipient[];
      try {
        recipients = await fetchAllPages<BroadcastRecipient>(
          (from, to) =>
            supabase
              .from('broadcast_recipients')
              .select('*, contact:contacts(*)')
              .eq('broadcast_id', broadcastId)
              .order('id')
              .range(from, to),
        );
      } catch {
        throw new Error(t('fetchRecipientsFailed'));
      }

      let failedCount = 0;
      const totalRecipients = recipients.length;

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      let heldLease: string | null = null;
      const keepDeliveryLease = async () => {
        heldLease = heldLeaseOrThrow(
          heldLease === null
            ? await acquireWizardDeliveryLease(supabase, broadcastId)
            : await renewWizardDeliveryLease(supabase, broadcastId, heldLease),
        );
      };
      let interruption: BroadcastSendInterruption | null = null;
      let entitlementStopped = false;

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);

        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => ({
            phone: r.contact!.phone as string,
            // Read back off the row rather than re-resolved, so this
            // pass and any later resume send identical params.
            params: Array.isArray(r.template_params) ? r.template_params : [],
            ...(messageParams ? { messageParams } : {}),
          }));

        if (apiRecipients.length === 0) continue;

        try {
          await keepDeliveryLease();
        } catch (err) {
          if (!(err instanceof DeliveryLeaseInterrupted)) throw err;
          interruption = err.interruption;
          break;
        }

        try {
          // Send the batch, waiting out a 429 rather than writing the
          // whole batch off as failed. Only 429 is replayed — see
          // batchRetryDelayMs for why nothing else can be.
          let data: { error?: string; results?: BroadcastApiResult[] } = {};
          for (let attempt = 1; ; attempt++) {
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                recipients: apiRecipients,
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
              }),
            });

            data = await res.json();
            if (res.ok) break;

            if (
              res.status === 403 &&
              ((data as { code?: string })?.code === 'entitlement_exceeded' ||
                (data as { code?: string })?.code === 'limit_reached')
            ) {
              throw new BroadcastEntitlementExceeded(
                (data as { error?: string })?.error ?? 'Plan limit reached',
              );
            }

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new Error(data.error || t('apiRequestFailed'));
            }
            await sleep(retryIn);
            await keepDeliveryLease();
          }

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            resultsByPhone.set(r.phone, r);
          }

          for (const recipient of batch) {
            const phone = recipient.contact?.phone;
            const result = phone ? resultsByPhone.get(phone) : undefined;

            if (!result) {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: t('noPhoneOnContact'),
                })
                .eq('id', recipient.id);
              continue;
            }

            if (result.status === 'sent') {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'sent',
                  sent_at: new Date().toISOString(),
                  whatsapp_message_id: result.whatsapp_message_id ?? null,
                  error_message: null,
                })
                .eq('id', recipient.id);
            } else {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: result.error ?? t('unknownError'),
                })
                .eq('id', recipient.id);
            }
          }
        } catch (err) {
          if (err instanceof DeliveryLeaseInterrupted) {
            interruption = err.interruption;
            break;
          }
          if (err instanceof BroadcastEntitlementExceeded) {
            // Out of monthly allowance. Leave this batch (and all
            // later ones) pending so the campaign can be resumed
            // after the plan is upgraded; do not write failure rows.
            entitlementStopped = true;
            break;
          }
          for (const recipient of batch) {
            failedCount++;
            await supabase
              .from('broadcast_recipients')
              .update({
                status: 'failed',
                error_message: err instanceof Error ? err.message : t('unknownError'),
              })
              .eq('id', recipient.id);
          }
        }

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      // Aggregate counts are maintained by the DB trigger (migration
      // 003); we only flip the final status here.
      setProgress(95);
      if (entitlementStopped) {
        throw new BroadcastEntitlementExceeded(
          'Outbound message allowance ran out partway through the send. The unsent recipients are still pending — upgrade your plan (or wait for the monthly reset) and press Resume to finish.',
        );
      }
      if (!interruption) {
        const finalStatus = failedCount === totalRecipients ? 'failed' : 'sent';
        const finalize = supabase
          .from('broadcasts')
          .update({ status: finalStatus, delivery_lease_until: null })
          .eq('id', broadcastId);
        await (heldLease === null
          ? finalize.is('delivery_lease_until', null)
          : finalize.eq('delivery_lease_until', heldLease));
      }

      setProgress(100);
      return { broadcastId, interruption };
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
