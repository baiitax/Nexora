import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import {
  verifyMetaWebhookSignature,
  verifyTokenMatches,
} from '@/lib/whatsapp/webhook-signature'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import {
  buildWebhookEventDrafts,
  persistWebhookEvents,
} from '@/lib/whatsapp/webhook-events'
import {
  getConnectionAppSecrets,
  resolveInboundConnection,
  connectionLog,
} from '@/lib/whatsapp/connections'
import { processPersistedEvent } from '@/lib/whatsapp/webhook-processor'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.

export const maxDuration = 60

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch verify tokens from BOTH stores: Phase 02 connections and
    // the legacy whatsapp_config (kept read-compatible until the
    // reconciliation migration drops it).
    const admin = supabaseAdmin()
    const { data: configs, error: configError } = await admin
      .from('whatsapp_config')
      .select('id, verify_token')
    const { data: connections } = await admin
      .from('whatsapp_connections')
      .select('id, verify_token_encrypted')

    if (configError) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any stored verify_token matches. Also collect the
    // matching legacy row so we can opportunistically upgrade its
    // token to GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    let matchedConnection = false
    for (const config of configs ?? []) {
      if (!config.verify_token) continue
      try {
        if (verifyTokenMatches(decrypt(config.verify_token), verifyToken)) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }
    if (!matchedConfig) {
      for (const conn of connections ?? []) {
        if (!conn.verify_token_encrypted) continue
        try {
          if (verifyTokenMatches(decrypt(conn.verify_token_encrypted), verifyToken)) {
            matchedConnection = true
            break
          }
        } catch {
          // Malformed / wrong-key token row — skip it and keep checking.
        }
      }
    }

    if (matchedConfig || matchedConnection) {
      // Fire-and-forget GCM upgrade for a legacy row. Safe to run on
      // every subscribe since it's a no-op once the column is GCM.
      // (Connections are always written GCM; nothing to upgrade.)
      if (matchedConfig && isLegacyFormat(matchedConfig.verify_token)) {
        void admin
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    console.warn('[webhook] rejected oversized payload')
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }
  const signature = request.headers.get('x-hub-signature-256')

  // Phase 02: a connection may live under its own Meta App — those
  // app secrets (stored per connection, encrypted at rest) participate
  // in signature validation alongside the deployment-level META_APP_SECRET.
  const admin = supabaseAdmin()
  let connectionSecrets: string[] = []
  try {
    connectionSecrets = (await getConnectionAppSecrets(admin)).map((s) => s.appSecret)
  } catch {
    connectionLog('warn', {}, 'per-connection app secret load failed — falling back to deployment secrets')
  }
  if (!verifyMetaWebhookSignature(rawBody, signature, connectionSecrets)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: {
    entry?: Array<{
      id: string
      changes?: Array<{ field: string; value: unknown }>
    }>
  }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Phase 02 (durable intake): persist one whatsapp_webhook_events row
  // PER UNIT OF WORK *before* acknowledging Meta. Never ack an event we
  // could not store — Meta would stop retrying and the customer's
  // message would be silently lost.
  const drafts = buildWebhookEventDrafts(body)
  // Resolve tenancy + the connection once per phone_number_id and
  // cache it for the fan-out of this delivery.
  const resolutionCache = new Map<
    string | null,
    Promise<{ accountId: string | null; connectionId: string | null }>
  >()
  const resolveForPersist = (pnid: string | null) => {
    const key = pnid ?? null
    let cached = resolutionCache.get(key)
    if (!cached) {
      cached = resolveInboundConnection(admin, pnid).then((resolved) => ({
        accountId: resolved?.accountId ?? null,
        connectionId: resolved?.connectionId ?? null,
      }))
      resolutionCache.set(key, cached)
    }
    return cached
  }
  const { persisted, duplicates, failed } = await persistWebhookEvents(admin, drafts, resolveForPersist)
  if (failed > 0) {
    // Anything unpersisted must NOT be acked: answer 500 so Meta
    // redelivers. Persisted rows dedupe on the retry via dedupe_key.
    connectionLog('error', {}, 'failed to persist webhook events — refusing to ack', {
      failed,
      persisted: persisted.length,
      duplicates,
    })
    return NextResponse.json({ error: 'Could not persist webhook events' }, { status: 500 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    for (const event of persisted) {
      await processPersistedEvent(event)
    }
  })

  return NextResponse.json(
    { status: 'received', persisted: persisted.length, duplicates },
    { status: 200 }
  )
}

/**
 * Process one persisted webhook event. Each unit of work is claimed
 * (pending/failed/dead → processing), handled, and marked processed —
 * or failed with the error message, advancing to the DLQ (`dead`)
 * once max attempts are exhausted.
 */
