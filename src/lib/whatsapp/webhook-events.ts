// ============================================================
// WhatsApp webhook events — durable intake & replay support
// (Phase 02, workstreams D + E)
//
// The gateway persists one `whatsapp_webhook_events` row PER UNIT OF
// WORK (per message / per status / per template change) BEFORE the
// 200 ack is sent, so a crash between ack and processing can never
// lose a customer's message. The `dedupe_key` unique index makes
// Meta's redeliveries idempotent: a replay inserts nothing and is
// reported as a duplicate.
//
// Processing happens after the ack; failures bump `attempts` and the
// row goes `failed` (retryable via the authenticated replay
// endpoint) or `dead` once `max_attempts` is exhausted (the DLQ).
// ============================================================

import crypto from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

import { isTemplateWebhookField } from '@/lib/whatsapp/template-webhook'

export type WebhookEventType = 'message' | 'status' | 'template' | 'unknown'

export interface WebhookEventDraft {
  dedupeKey: string
  eventType: WebhookEventType
  phoneNumberId: string | null
  payload: Record<string, unknown>
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

/**
 * Minimal structural shape of a webhook body — deliberately loose so
 * the route's strongly-typed WhatsAppWebhookEntry is assignable.
 * Unknown fields ride along untouched in the persisted payload.
 */
interface RawChange {
  field: string
  value: unknown
}
interface RawEntry {
  id: string
  changes?: RawChange[]
}
interface ChangeValueShape {
  metadata?: { phone_number_id?: string } | null
  messages?: { id: string; timestamp?: string }[]
  contacts?: Record<string, unknown>[] | undefined
  statuses?: { id: string; status: string; timestamp?: string }[]
}

/**
 * Expand a webhook body into per-unit drafts. Pure function —
 * resolution of connections happens in the gateway (it needs DB).
 */
export function buildWebhookEventDrafts(body: { entry?: RawEntry[] }): WebhookEventDraft[] {
  const drafts: WebhookEventDraft[] = []
  if (!body.entry) return drafts

  for (const entry of body.entry) {
    for (const change of entry.changes ?? []) {
      const wabaId = entry.id
      const value = (change.value ?? {}) as ChangeValueShape
      const phoneNumberId = value.metadata?.phone_number_id ?? null

      // Template lifecycle events — one row each, keyed by content
      // hash (they carry no message id).
      if (isTemplateWebhookField(change.field)) {
        drafts.push({
          dedupeKey: `tpl:${change.field}:${sha256(JSON.stringify(change.value ?? {}))}`,
          eventType: 'template',
          phoneNumberId,
          payload: { entry_id: wabaId, field: change.field, value: change.value ?? {} },
        })
        continue
      }

      if (value?.statuses?.length) {
        for (const status of value.statuses) {
          drafts.push({
            dedupeKey: `status:${status.id}:${status.status}:${status.timestamp ?? ''}`,
            eventType: 'status',
            phoneNumberId,
            payload: { entry_id: wabaId, status, metadata: value.metadata ?? null },
          })
        }
      }

      if (value?.messages?.length) {
        const contacts = value.contacts ?? []
        for (let i = 0; i < value.messages.length; i++) {
          const message = value.messages[i]
          const contact = contacts[i] ?? contacts[0] ?? null
          drafts.push({
            dedupeKey: `msg:${message.id}`,
            eventType: 'message',
            phoneNumberId,
            payload: { entry_id: wabaId, message, contact, metadata: value.metadata ?? null },
          })
        }
        continue
      }

      // Change with no messages and no statuses (e.g. an unknown
      // subscribe field): persist for observability, keyed by content.
      if (!value?.statuses?.length) {
        drafts.push({
          dedupeKey: `evt:${sha256(JSON.stringify({ field: change.field, value: change.value ?? null }))}`,
          eventType: 'unknown',
          phoneNumberId,
          payload: { entry_id: wabaId, field: change.field, value: change.value ?? null },
        })
      }
    }
  }
  return drafts
}

export interface PersistedEvent {
  id: string
  dedupeKey: string
  eventType: WebhookEventType
  phoneNumberId: string | null
  accountId: string | null
  connectionId: string | null
  payload: Record<string, unknown>
}

/**
 * INSERT ... ON CONFLICT DO NOTHING, returning the rows that were
 * actually persisted (duplicates return no row). `accountId` /
 * `connectionId` are resolved by the caller once per phone_number_id.
 */
export async function persistWebhookEvents(
  db: SupabaseClient,
  drafts: WebhookEventDraft[],
  resolve: (phoneNumberId: string | null) => Promise<{ accountId: string | null; connectionId: string | null }>,
): Promise<{ persisted: PersistedEvent[]; duplicates: number; failed: number }> {
  const persisted: PersistedEvent[] = []
  let duplicates = 0
  let failed = 0

  for (const draft of drafts) {
    const { accountId, connectionId } = await resolve(draft.phoneNumberId)
    const { data, error } = await db
      .from('whatsapp_webhook_events')
      .insert({
        account_id: accountId,
        connection_id: connectionId,
        dedupe_key: draft.dedupeKey,
        event_type: draft.eventType,
        phone_number_id: draft.phoneNumberId,
        payload: draft.payload,
        signature_valid: true,
      })
      .select('id')
    if (error) {
      // 23505 = unique_violation → idempotent replay, not a failure.
      if ((error as { code?: string }).code === '23505' || /duplicate|unique/i.test(error.message)) {
        duplicates += 1
        continue
      }
      failed += 1
      console.error(JSON.stringify({ level: 'error', scope: 'whatsapp', msg: 'webhook event persist failed', dedupe_key: draft.dedupeKey, error: error.message }))
      continue
    }
    if (!data || data.length === 0) {
      duplicates += 1
      continue
    }
    persisted.push({
      id: data[0].id as string,
      dedupeKey: draft.dedupeKey,
      eventType: draft.eventType,
      phoneNumberId: draft.phoneNumberId,
      accountId,
      connectionId,
      payload: draft.payload,
    })
  }
  return { persisted, duplicates, failed }
}

/**
 * Claim an event for processing. Rows in `pending` (fresh delivery),
 * `failed` or `dead` (operator-triggered replay) may be claimed;
 * `processing` rows belong to another worker and are left alone.
 * Returns true when this caller won the claim.
 */
export async function claimEvent(db: SupabaseClient, id: string): Promise<boolean> {
  const { data, error } = await db
    .from('whatsapp_webhook_events')
    .update({ processing_status: 'processing' })
    .eq('id', id)
    .in('processing_status', ['pending', 'failed', 'dead'])
    .select('id')
  if (error) {
    console.error(JSON.stringify({ level: 'error', scope: 'whatsapp', msg: 'event claim failed', event_id: id, error: error.message }))
    return false
  }
  return (data?.length ?? 0) > 0
}

export async function markEventProcessed(db: SupabaseClient, id: string): Promise<void> {
  await db
    .from('whatsapp_webhook_events')
    .update({ processing_status: 'processed', processed_at: new Date().toISOString(), last_error: null })
    .eq('id', id)
}

/**
 * Record a processing failure. Increments attempts and routes to the
 * DLQ (`dead`) once max_attempts is exhausted — the replay endpoint
 * operates on `failed` and `dead` rows.
 */
export async function markEventFailed(
  db: SupabaseClient,
  id: string,
  errorMessage: string,
): Promise<void> {
  const { data } = await db
    .from('whatsapp_webhook_events')
    .select('attempts, max_attempts')
    .eq('id', id)
    .maybeSingle()
  const attempts = (data?.attempts ?? 0) + 1
  const maxAttempts = data?.max_attempts ?? 5
  await db
    .from('whatsapp_webhook_events')
    .update({
      processing_status: attempts >= maxAttempts ? 'dead' : 'failed',
      attempts,
      last_error: errorMessage.slice(0, 1000),
    })
    .eq('id', id)
}
