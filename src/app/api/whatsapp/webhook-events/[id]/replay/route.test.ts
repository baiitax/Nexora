import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  ctx: {
    supabase: null as unknown,
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin' as string,
    account: { id: 'acc-1', name: 'Acme' },
  },
  rateLimitOk: true,
  eventRow: null as Record<string, unknown> | null,
  afterRow: null as Record<string, unknown> | null,
  requireRoleError: null as Error | null,
  processCalls: [] as unknown[],
  recordedEvents: [] as Record<string, unknown>[],
  selectCount: 0,
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.requireRoleError) throw h.requireRoleError
    return h.ctx
  },
  toErrorResponse: (err: unknown) => {
    const e = err as { status?: number; message?: string }
    return new Response(JSON.stringify({ error: e.message ?? 'error' }), {
      status: e.status ?? 500,
      headers: { 'Content-Type': 'application/json' },
    })
  },
}))

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappAdmin: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: () => ({ success: h.rateLimitOk }),
  rateLimitResponse: () => new Response(null, { status: 429 }),
}))

vi.mock('@/lib/whatsapp/webhook-processor', () => ({
  processPersistedEvent: async (event: unknown) => {
    h.processCalls.push(event)
  },
}))

vi.mock('@/lib/whatsapp/connections', () => ({
  recordConnectionEvent: async (_db: unknown, input: Record<string, unknown>) => {
    h.recordedEvents.push(input)
  },
}))

// RLS-shaped stub: the first whatsapp_webhook_events select returns the
// event row; the read-back returns `afterRow`.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({}),
}))

function makeCtxSupabase() {
  return {
    from(table: string) {
      if (table !== 'whatsapp_webhook_events') {
        throw new Error(`unexpected table ${table}`)
      }
      const builder: Record<string, unknown> = {}
      builder.select = () => builder
      builder.eq = () => builder
      builder.maybeSingle = async () => {
        h.selectCount++
        // First read = the pre-flight lookup; second = read-back.
        return {
          data: h.selectCount === 1 ? h.eventRow : (h.afterRow ?? h.eventRow),
          error: null,
        }
      }
      return builder
    },
  }
}

import { POST } from './route'

function call(id: string) {
  return POST(new Request(`http://localhost/api/whatsapp/webhook-events/${id}/replay`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  })
}

const EVENT_ID = '123e4567-e89b-12d3-a456-426655440000'

const BASE_EVENT = {
  id: EVENT_ID,
  account_id: 'acc-1',
  connection_id: 'conn-1',
  dedupe_key: 'msg:wamid.1',
  event_type: 'message',
  phone_number_id: 'pn-1',
  payload: { message: { id: 'wamid.1' } },
  processing_status: 'failed',
  attempts: 2,
  max_attempts: 5,
  last_error: 'boom',
  received_at: '2026-11-29T00:00:00Z',
}

beforeEach(() => {
  h.ctx.supabase = makeCtxSupabase()
  h.rateLimitOk = true
  h.eventRow = { ...BASE_EVENT }
  h.afterRow = { processing_status: 'processed', attempts: 3, last_error: null }
  h.requireRoleError = null
  h.processCalls = []
  h.recordedEvents = []
  h.selectCount = 0
})

describe('POST /api/whatsapp/webhook-events/[id]/replay', () => {
  it('replays a failed event and reports the outcome', async () => {
    const res = await call(EVENT_ID)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('processed')
    expect(body.attempts).toBe(3)
    expect(h.processCalls).toHaveLength(1)
    expect(h.processCalls[0]).toMatchObject({ id: EVENT_ID, dedupeKey: 'msg:wamid.1' })
    // Audit event recorded against the connection
    expect(h.recordedEvents).toHaveLength(1)
    expect(h.recordedEvents[0]).toMatchObject({
      connectionId: 'conn-1',
      accountId: 'acc-1',
      eventType: 'webhook_event_replay',
    })
    expect(h.recordedEvents[0].metadata).toMatchObject({
      fromStatus: 'failed',
      toStatus: 'processed',
    })
  })

  it('rejects a malformed event id', async () => {
    const res = await call('not-a-uuid')
    expect(res.status).toBe(400)
    expect(h.processCalls).toHaveLength(0)
  })

  it('404s when the event is not visible to this org (tenancy)', async () => {
    // RLS + the account filter mean a foreign event reads as absent.
    h.eventRow = null
    const res = await call(EVENT_ID)
    expect(res.status).toBe(404)
    expect(h.processCalls).toHaveLength(0)
  })

  it('returns already_processed for a processed event without re-executing', async () => {
    h.eventRow = { ...BASE_EVENT, processing_status: 'processed' }
    const res = await call(EVENT_ID)
    expect(res.status).toBe(200)
    expect((await res.json()).status).toBe('already_processed')
    expect(h.processCalls).toHaveLength(0)
  })

  it('409s while another worker holds the claim', async () => {
    h.eventRow = { ...BASE_EVENT, processing_status: 'processing' }
    const res = await call(EVENT_ID)
    expect(res.status).toBe(409)
    expect(h.processCalls).toHaveLength(0)
  })

  it('reports DLQ outcome with 502 when processing fails again', async () => {
    h.afterRow = { processing_status: 'dead', attempts: 5, last_error: 'still broken' }
    const res = await call(EVENT_ID)
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.status).toBe('dead')
    expect(body.attempts).toBe(5)
  })

  it('bubbles auth failures from requireRole', async () => {
    h.requireRoleError = Object.assign(new Error('nope'), { status: 403 })
    const res = await call(EVENT_ID)
    expect(res.status).toBe(403)
    expect(h.processCalls).toHaveLength(0)
  })

  it('rate-limits replays', async () => {
    h.rateLimitOk = false
    const res = await call(EVENT_ID)
    expect(res.status).toBe(429)
    expect(h.processCalls).toHaveLength(0)
  })
})
