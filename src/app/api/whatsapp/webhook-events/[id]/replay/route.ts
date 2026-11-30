import { NextResponse } from 'next/server'
import {
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { processPersistedEvent } from '@/lib/whatsapp/webhook-processor'
import {
  recordConnectionEvent,
} from '@/lib/whatsapp/connections'
import type {
  PersistedEvent,
  WebhookEventType,
} from '@/lib/whatsapp/webhook-events'

// The processor can fan out to media Meta calls; give it the same
// headroom as the live webhook route.
export const maxDuration = 60

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * POST /api/whatsapp/webhook-events/[id]/replay — Phase 02
 *
 * Replays one persisted webhook event through the same pipeline the
 * live `after()` callback uses (claim → handle → mark processed /
 * failed). Intended for events that landed in `failed` / `dead`
 * (the dead-letter queue) after Meta or a downstream flake ate the
 * original delivery.
 *
 * Tenancy: the event is read through the caller's RLS-scoped client —
 * the `whatsapp_webhook_events` SELECT policy only lets org admins
 * see their own account's rows — and re-filtered on `account_id` as
 * defense in depth. An event whose tenancy was never resolved
 * (`account_id IS NULL`) is not replayable through the API by design;
 * it needs manual reconciliation against the owning number.
 *
 * Safe to replay: the handlers are idempotent on Meta's wamid /
 * status timestamp, and `claimEvent` atomically flips the row out of
 * `failed`/`dead`, so two concurrent replays can't both run.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  let ctx
  try {
    ctx = await requireRole('admin')
  } catch (err) {
    return toErrorResponse(err)
  }

  const limit = await checkRateLimit(
    `whatsapp-admin:${ctx.userId}`,
    RATE_LIMITS.whatsappAdmin,
  )
  if (!limit.success) return rateLimitResponse(limit)

  const { id } = await params
  if (!UUID_RE.test(id)) {
    return NextResponse.json({ error: 'Invalid event id' }, { status: 400 })
  }

  const { data: event, error } = await ctx.supabase
    .from('whatsapp_webhook_events')
    .select(
      'id, account_id, connection_id, dedupe_key, event_type, phone_number_id, payload, processing_status, attempts, max_attempts, last_error, received_at',
    )
    .eq('id', id)
    .eq('account_id', ctx.accountId)
    .maybeSingle()

  if (error) {
    console.error('[webhook-replay] lookup failed:', error.message)
    return NextResponse.json({ error: 'Event lookup failed' }, { status: 500 })
  }
  if (!event) {
    // 404 (not 403): don't leak whether an id exists in another org.
    return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  }

  if (event.processing_status === 'processed') {
    return NextResponse.json(
      { status: 'already_processed', attempts: event.attempts },
      { status: 200 },
    )
  }
  if (event.processing_status === 'processing') {
    // Another worker (live `after()` or a concurrent replay) holds the
    // claim; replaying now would double-execute.
    return NextResponse.json(
      { error: 'Event is currently being processed' },
      { status: 409 },
    )
  }

  const replay: PersistedEvent = {
    id: event.id,
    dedupeKey: event.dedupe_key,
    eventType: event.event_type as WebhookEventType,
    phoneNumberId: event.phone_number_id ?? null,
    accountId: event.account_id ?? null,
    connectionId: event.connection_id ?? null,
    payload: (event.payload ?? {}) as Record<string, unknown>,
  }

  const fromStatus = event.processing_status as string
  await processPersistedEvent(replay)

  // Read back the outcome under the same RLS scope.
  const { data: after } = await ctx.supabase
    .from('whatsapp_webhook_events')
    .select('processing_status, attempts, last_error')
    .eq('id', id)
    .maybeSingle()

  const toStatus = (after?.processing_status ?? 'unknown') as string

  // Best-effort audit trail on the connection, when there is one.
  if (event.connection_id) {
    await recordConnectionEvent(ctx.supabase, {
      connectionId: event.connection_id,
      accountId: ctx.accountId,
      eventType: 'webhook_event_replay',
      actorUserId: ctx.userId,
      metadata: {
        eventId: event.id,
        eventType: event.event_type,
        fromStatus,
        toStatus,
        attempts: after?.attempts ?? null,
      },
    })
  }

  const ok = toStatus === 'processed'
  return NextResponse.json(
    {
      status: ok ? 'processed' : toStatus,
      attempts: after?.attempts ?? event.attempts + 1,
      last_error: after?.last_error ?? null,
    },
    { status: ok ? 200 : 502 },
  )
}
