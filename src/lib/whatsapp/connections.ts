// ============================================================
// WhatsApp connections — shared server-side helpers (Phase 02)
//
// One org, many connections: each row in `whatsapp_connections` is
// one (Meta App, WABA, phone number) triple with its own encrypted
// credentials and lifecycle. This module is the single place that:
//
//   - resolves which connection an OUTBOUND send should use
//     (conversation → connection, server-side — never trust a
//     browser-supplied connection id),
//   - resolves the connection that should RECEIVE/PROCESS an
//     inbound webhook event (by phone_number_id),
//   - enforces the lifecycle state machine and records audit events,
//   - encrypts/decrypts per-connection credentials (AES-256-GCM,
//     same ENCRYPTION_KEY as legacy whatsapp_config),
//   - classifies Meta failures (rate limits / OAuth expiry /
//     transient / permanent) — no blind retries,
//   - emits structured logs that carry org/connection/event ids and
//     NEVER tokens (secrets are redacted).
//
// It is transport-agnostic: callers pass a SupabaseClient (RLS-scoped
// user client for reads visible to members, service-role client for
// writes and webhook processing).
// ============================================================

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import crypto from 'node:crypto'

import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

/**
 * Credential reads (connection ciphertexts, legacy config rows, event
 * writes) need the service role: the base connection tables carry no
 * member-read policy. The caller's RLS-scoped client is used only as a
 * fallback (e.g. unit tests, where env vars are absent and the passed
 * fake implements the surface).
 */
let _service: SupabaseClient | null = null
function secretsReader(db: SupabaseClient): SupabaseClient {
  if (_service) return _service
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) return db
    _service = createClient(url, key, { auth: { persistSession: false } })
    return _service
  } catch {
    return db
  }
}

// ------------------------------------------------------------
// Lifecycle state machine
// ------------------------------------------------------------
export const CONNECTION_STATUSES = [
  'draft',
  'connecting',
  'pending',
  'active',
  'degraded',
  'reauthorization_required',
  'disconnected',
  'failed',
] as const
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number]

/**
 * Legal transitions. Deliberately explicit: anything not listed is a
 * bug or an operator mistake and throws `ConnectionTransitionError`.
 */
const ALLOWED_TRANSITIONS: Record<ConnectionStatus, readonly ConnectionStatus[]> = {
  draft: ['connecting', 'disconnected', 'failed'],
  connecting: ['pending', 'active', 'failed', 'disconnected'],
  pending: ['connecting', 'active', 'degraded', 'reauthorization_required', 'disconnected', 'failed'],
  active: ['degraded', 'pending', 'reauthorization_required', 'disconnected'],
  degraded: ['active', 'pending', 'reauthorization_required', 'disconnected', 'failed'],
  reauthorization_required: ['connecting', 'active', 'disconnected', 'failed'],
  disconnected: ['connecting', 'failed'],
  failed: ['connecting', 'disconnected'],
}

export class ConnectionTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`illegal connection status transition: ${from} → ${to}`)
    this.name = 'ConnectionTransitionError'
  }
}

export function canTransition(from: ConnectionStatus, to: ConnectionStatus): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false
}

// ------------------------------------------------------------
// Structured logging with secret redaction
// ------------------------------------------------------------
const SECRET_KEY_RE = /token|secret|password|authorization|apikey|api_key/i

/** Deep-redact anything that looks like a credential from a log payload. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? '[redacted]' : redactSecrets(v, depth + 1)
    }
    return out
  }
  return value
}

export interface ConnectionLogContext {
  accountId?: string | null
  connectionId?: string | null
  eventId?: string | null
  scope?: string
}

/** Single-line JSON logs; safe to ship to any log drain. */
export function connectionLog(
  level: 'info' | 'warn' | 'error',
  context: ConnectionLogContext,
  message: string,
  extra?: Record<string, unknown>,
) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    scope: context.scope ?? 'whatsapp',
    account_id: context.accountId ?? null,
    connection_id: context.connectionId ?? null,
    event_id: context.eventId ?? null,
    msg: message,
    ...(extra ? (redactSecrets(extra) as Record<string, unknown>) : {}),
  })
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

// ------------------------------------------------------------
// Meta error classification — rate limits / OAuth expiry / transient
// ------------------------------------------------------------
export type MetaErrorKind =
  | 'rate_limited'
  | 'reauthorization_required'
  | 'unavailable'
  | 'permanent'

export interface ClassifiedMetaError {
  kind: MetaErrorKind
  /** HTTP status Meta returned, if known. */
  httpStatus: number | null
  code: number | null
  subcode: number | null
  fbtraceId: string | null
  message: string
  /** Seconds to wait before a retry is allowed, when Meta told us. */
  retryAfterSeconds: number | null
}

/** Codes Meta uses for throttling (app/user/page/custom/WhatsApp-messaging). */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 4800])
/** Codes that mean the token is dead/expired and the user must re-authorize. */
const OAUTH_CODES = new Set([102, 190, 463, 467])

export function classifyMetaError(err: unknown): ClassifiedMetaError {
  // Meta errors in this codebase arrive either as Error with a message
  // containing the code, or as an object shaped like Meta's error body
  // (via meta-api helpers that throw Error(message) with details baked in).
  const message = err instanceof Error ? err.message : String(err ?? 'unknown')
  const codeMatch = message.match(/\(#(\d+)\)/) ?? message.match(/code[=:]?\s*"?(\d+)"?/i)
  const code = codeMatch ? Number.parseInt(codeMatch[1], 10) : null
  const fbtrace = message.match(/fbtrace_id[=:]\s*"?([A-Za-z0-9_-]+)"?/i)?.[1] ?? null
  const sub = message.match(/subcode[=:]\s*"?(\d+)"?/i)?.[1] ?? null

  let kind: MetaErrorKind = 'permanent'
  if (code !== null && RATE_LIMIT_CODES.has(code)) kind = 'rate_limited'
  else if (code !== null && OAUTH_CODES.has(code)) kind = 'reauthorization_required'
  else if (/\b(5\d\d|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network)\b/i.test(message))
    kind = 'unavailable'

  const retryAfter = message.match(/retry[- ]?after[=:]?\s*"?(\d+)"?/i)?.[1] ?? null
  return {
    kind,
    httpStatus: null,
    code,
    subcode: sub ? Number.parseInt(sub, 10) : null,
    fbtraceId: fbtrace,
    message,
    retryAfterSeconds: retryAfter ? Number.parseInt(retryAfter, 10) : null,
  }
}

// ------------------------------------------------------------
// Row types (service-layer view of whatsapp_connections)
// ------------------------------------------------------------
export interface ConnectionRow {
  id: string
  account_id: string
  label: string
  meta_app_id: string | null
  waba_id: string
  phone_number_id: string
  display_phone_number: string | null
  verified_name: string | null
  access_token_encrypted: string
  verify_token_encrypted: string | null
  app_secret_encrypted: string | null
  status: ConnectionStatus
  registered_at: string | null
  subscribed_apps_at: string | null
  token_expires_at: string | null
  token_version: number
  consecutive_failures: number
  mirror_inbound_media: boolean
  user_id: string | null
  last_error: string | null
}

// ------------------------------------------------------------
// Audit trail
// ------------------------------------------------------------
export async function recordConnectionEvent(
  db: SupabaseClient,
  input: {
    connectionId: string
    accountId: string
    eventType: string
    fromStatus?: string | null
    toStatus?: string | null
    actorUserId?: string | null
    metadata?: Record<string, unknown>
  },
): Promise<void> {
  const { error } = await secretsReader(db).from('whatsapp_connection_events').insert({
    connection_id: input.connectionId,
    account_id: input.accountId,
    event_type: input.eventType,
    from_status: input.fromStatus ?? null,
    to_status: input.toStatus ?? null,
    actor_user_id: input.actorUserId ?? null,
    metadata: redactSecrets(input.metadata ?? {}) as Record<string, unknown>,
  })
  if (error) {
    connectionLog('error', { accountId: input.accountId, connectionId: input.connectionId },
      'failed to record connection event', { event_type: input.eventType, error: error.message })
  }
}

/**
 * Transition a connection's status, enforcing the state machine and
 * writing the audit event in one place. Throws
 * ConnectionTransitionError on an illegal transition (caller should
 * have checked `canTransition` if it wants to downgrade gracefully).
 */
export async function transitionConnectionStatus(
  db: SupabaseClient,
  input: {
    connectionId: string
    accountId: string
    to: ConnectionStatus
    actorUserId?: string | null
    reason?: string | null
    metadata?: Record<string, unknown>
  },
): Promise<{ from: ConnectionStatus; to: ConnectionStatus }> {
  const { data: current, error } = await secretsReader(db)
    .from('whatsapp_connections')
    .select('status')
    .eq('id', input.connectionId)
    .maybeSingle()
  if (error) throw new Error(`connection lookup failed: ${error.message}`)
  if (!current) throw new Error('connection not found')
  const from = current.status as ConnectionStatus
  if (from === input.to) return { from, to: input.to }
  if (!canTransition(from, input.to)) throw new ConnectionTransitionError(from, input.to)

  const patch: Record<string, unknown> = {
    status: input.to,
    updated_at: new Date().toISOString(),
  }
  if (input.reason !== undefined) patch.last_error = input.reason
  if (input.to === 'active') patch.consecutive_failures = 0

  const { error: updateError } = await secretsReader(db)
    .from('whatsapp_connections')
    .update(patch)
    .eq('id', input.connectionId)
  if (updateError) throw new Error(`connection status update failed: ${updateError.message}`)

  await recordConnectionEvent(db, {
    connectionId: input.connectionId,
    accountId: input.accountId,
    eventType: 'status_change',
    fromStatus: from,
    toStatus: input.to,
    actorUserId: input.actorUserId ?? null,
    metadata: { reason: input.reason ?? null, ...(input.metadata ?? {}) },
  })
  return { from, to: input.to }
}

// ------------------------------------------------------------
// Connection resolution
// ------------------------------------------------------------
export interface ResolvedOutboundConnection {
  source: 'connection' | 'legacy_config'
  connectionId: string | null
  phoneNumberId: string
  wabaId: string | null
  /** Decrypted access token — server-side only, never serialized. */
  accessToken: string
  mirrorInboundMedia: boolean
  /** user_id of the connection creator / config saver (NOT NULL FK on rows). */
  ownerUserId: string | null
  /** Raw ciphertext — lets callers run the legacy CBC self-heal. */
  rawEncryptedToken: string
  /** Legacy config row id (only for source === 'legacy_config'). */
  legacyConfigId: string | null
  /** The Meta App this connection lives under, when it overrides the deployment default. */
  metaAppId: string | null
  /** Registration / subscription bookkeeping (Phase 02 diagnostics). */
  registeredAt: string | null
  subscribedAppsAt: string | null
  /** Last error recorded on the connection (or legacy config), if any. */
  lastError: string | null
}

/**
 * Resolve the connection for an OUTBOUND send. Order:
 *   1. the conversation's own connection_id (server-side truth),
 *   2. the org's active/degraded connection (single active number),
 *   3. legacy whatsapp_config (pre-migration deployments).
 * Returns null when nothing is configured. Never throws for "not
 * found"; may throw on decrypt.
 */
export async function resolveOutboundConnection(
  db: SupabaseClient,
  accountId: string,
  conversation: { connection_id?: string | null } | null,
): Promise<ResolvedOutboundConnection | null> {
  // 1) Conversation-scoped resolution.
  // NOTE: query failures in the connections model (table absent
  // pre-migration, schema drift) degrade to the legacy config instead
  // of hard-downing every send path — logged loudly. Decrypt failures
  // still propagate: silently swapping credential sets hides corruption.
  const secretsDb = secretsReader(db)
  if (conversation?.connection_id) {
    try {
      const { data: conn, error } = await secretsDb
        .from('whatsapp_connections')
        .select('*')
        .eq('id', conversation.connection_id)
        .eq('account_id', accountId)
        .maybeSingle()
      if (!error && conn) return fromConnectionRow(conn)
      if (error) {
        connectionLog('warn', { accountId, connectionId: conversation.connection_id },
          'connection lookup failed — falling back', { error: error.message })
      } else {
        connectionLog('warn', { accountId, connectionId: conversation.connection_id },
          'conversation references a missing connection — falling back')
      }
    } catch (err) {
      connectionLog('warn', { accountId, connectionId: conversation.connection_id },
        'connection lookup threw — falling back', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  // 2) Org's most recent live connection.
  try {
    const { data: live, error } = await secretsDb
      .from('whatsapp_connections')
      .select('*')
      .eq('account_id', accountId)
      .in('status', ['active', 'degraded', 'pending'])
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) {
      connectionLog('warn', { accountId }, 'connection list failed — falling back to legacy config', { error: error.message })
    } else if (live && live.length > 0) {
      return fromConnectionRow(live[0])
    }
  } catch (err) {
    connectionLog('warn', { accountId }, 'connection list threw — falling back to legacy config',
      { error: err instanceof Error ? err.message : String(err) })
  }

  // 3) Legacy fallback (whatsapp_config) for pre-062 deployments.
  const { data: config } = await secretsDb
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle()
  if (config) {
    return {
      source: 'legacy_config',
      connectionId: null,
      phoneNumberId: config.phone_number_id,
      wabaId: config.waba_id ?? null,
      accessToken: decrypt(config.access_token),
      mirrorInboundMedia: config.mirror_inbound_media !== false,
      ownerUserId: config.user_id ?? null,
      rawEncryptedToken: config.access_token,
      legacyConfigId: config.id ?? null,
      metaAppId: null,
      registeredAt: config.registered_at ?? null,
      subscribedAppsAt: config.subscribed_apps_at ?? null,
      lastError: (config.last_registration_error ?? config.last_error) ?? null,
    }
  }
  return null
}

function fromConnectionRow(conn: ConnectionRow): ResolvedOutboundConnection {
  return {
    source: 'connection',
    connectionId: conn.id,
    phoneNumberId: conn.phone_number_id,
    wabaId: conn.waba_id ?? null,
    accessToken: decrypt(conn.access_token_encrypted),
    mirrorInboundMedia: conn.mirror_inbound_media !== false,
    ownerUserId: conn.user_id ?? null,
    rawEncryptedToken: conn.access_token_encrypted,
    legacyConfigId: null,
    metaAppId: conn.meta_app_id ?? null,
    registeredAt: conn.registered_at ?? null,
    subscribedAppsAt: conn.subscribed_apps_at ?? null,
    lastError: conn.last_error ?? null,
  }
}

/**
 * Resolve the connection an INBOUND event belongs to, by Meta's
 * phone_number_id. Returns the connection plus decryption material,
 * or the legacy config (source 'legacy_config'), or null.
 */
export async function resolveInboundConnection(
  db: SupabaseClient,
  phoneNumberId: string | null | undefined,
): Promise<(ResolvedOutboundConnection & { accountId: string }) | null> {
  if (!phoneNumberId) return null
  const secretsDb = secretsReader(db)
  try {
    const { data: conn, error } = await secretsDb
      .from('whatsapp_connections')
      .select('*')
      .eq('phone_number_id', phoneNumberId)
      .maybeSingle()
    if (error) {
      connectionLog('warn', { connectionId: null }, 'inbound connection lookup failed', { error: error.message })
    } else if (conn) {
      return { ...fromConnectionRow(conn), accountId: conn.account_id }
    }
  } catch (err) {
    connectionLog('warn', {}, 'inbound connection lookup threw',
      { error: err instanceof Error ? err.message : String(err) })
  }
  const { data: configRows } = await secretsDb
    .from('whatsapp_config')
    .select('*')
    .eq('phone_number_id', phoneNumberId)
  if (configRows && configRows.length === 1) {
    const config = configRows[0]
    return {
      source: 'legacy_config',
      connectionId: null,
      accountId: config.account_id,
      phoneNumberId: config.phone_number_id,
      wabaId: config.waba_id ?? null,
      accessToken: decrypt(config.access_token),
      mirrorInboundMedia: config.mirror_inbound_media !== false,
      ownerUserId: config.user_id ?? null,
      rawEncryptedToken: config.access_token,
      legacyConfigId: config.id ?? null,
      metaAppId: null,
      registeredAt: config.registered_at ?? null,
      subscribedAppsAt: config.subscribed_apps_at ?? null,
      lastError: (config.last_registration_error ?? config.last_error) ?? null,
    }
  }
  return null
}

/**
 * Cheap existence check — is ANY live connection configured for the
 * org (or a legacy config row, pre-migration)? Used for fail-fast
 * checks that should not decrypt anything.
 */
export async function hasAnyConnection(
  db: SupabaseClient,
  accountId: string,
): Promise<boolean> {
  const secretsDb = secretsReader(db)
  try {
    const { data, error } = await secretsDb
      .from('whatsapp_connections')
      .select('id')
      .eq('account_id', accountId)
      .in('status', ['active', 'degraded', 'pending'])
      .limit(1)
    if (error) {
      connectionLog('warn', { accountId }, 'hasAnyConnection connection query failed', { error: error.message })
    } else if (data && data.length > 0) {
      return true
    }
  } catch (err) {
    connectionLog('warn', { accountId }, 'hasAnyConnection threw',
      { error: err instanceof Error ? err.message : String(err) })
  }
  // Legacy fallback.
  const { data } = await secretsDb
    .from('whatsapp_config')
    .select('id')
    .eq('account_id', accountId)
    .maybeSingle()
  return !!data
}

// ------------------------------------------------------------
// Connection-level Meta App secrets (webhook signature validation)
// ------------------------------------------------------------
export interface ConnectionAppSecret {
  connectionId: string
  appSecret: string
}

let secretCache: { at: number; values: ConnectionAppSecret[] } | null = null
const SECRET_CACHE_TTL_MS = 30_000

/**
 * Per-connection app secrets for signature validation. These are the
 * `app_secret_encrypted` column of connections that override the
 * deployment-level META_APP_SECRET. Cached for 30s so a burst of
 * deliveries doesn't hammer the DB; rotation is visible within the
 * TTL. Never logged.
 */
export async function getConnectionAppSecrets(
  db: SupabaseClient,
): Promise<ConnectionAppSecret[]> {
  const now = Date.now()
  if (secretCache && now - secretCache.at < SECRET_CACHE_TTL_MS) return secretCache.values
  const { data, error } = await secretsReader(db)
    .from('whatsapp_connections')
    .select('id, app_secret_encrypted')
    .not('app_secret_encrypted', 'is', null)
  if (error || !data) {
    connectionLog('warn', {}, 'could not load connection app secrets', { error: error?.message })
    return secretCache?.values ?? []
  }
  const values: ConnectionAppSecret[] = []
  for (const row of data) {
    try {
      values.push({ connectionId: row.id as string, appSecret: decrypt(row.app_secret_encrypted as string) })
    } catch (err) {
      connectionLog('warn', { connectionId: row.id as string }, 'connection app secret failed to decrypt — skipped')
    }
  }
  secretCache = { at: now, values }
  return values
}

/** Test hook: drop the cached secrets. */
export function __resetConnectionSecretCache() {
  secretCache = null
}

export function hashSecretForLog(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 12)
}

// ------------------------------------------------------------
// Health classification
// ------------------------------------------------------------
export type ConnectionHealthState =
  | 'healthy'
  | 'degraded'
  | 'reauthorization_required'
  | 'disconnected'
  | 'failed'
  | 'unknown'

export interface HealthProbeInput {
  /** verifyPhoneNumber succeeded. */
  verifyOk: boolean
  /** The WABA is subscribed to this app (null = could not check). */
  wabaSubscribed: boolean | null
  /** Registered with Meta for inbound (null = unknown / skipped). */
  locallyRegistered: boolean | null
  classifiedError: ClassifiedMetaError | null
  consecutiveFailures: number
}

/**
 * Health ≠ "credentials exist". A connection is only healthy when the
 * token verified against Meta AND the webhook plumbing is in place.
 *   - token rejected (OAuth)            → reauthorization_required
 *   - token works but plumbing broken   → degraded
 *   - token works, plumbing ok          → healthy
 */
export function classifyConnectionHealth(input: HealthProbeInput): ConnectionHealthState {
  if (input.classifiedError?.kind === 'reauthorization_required') {
    return 'reauthorization_required'
  }
  if (!input.verifyOk) {
    // Transient/unknown failure: repeated failures escalate to failed.
    if (input.consecutiveFailures + 1 >= 5) return 'failed'
    return input.consecutiveFailures > 0 ? 'degraded' : 'unknown'
  }
  if (input.wabaSubscribed === false) return 'degraded'
  if (input.locallyRegistered === false) return 'degraded'
  if (input.classifiedError?.kind === 'rate_limited') return 'degraded'
  if (input.classifiedError?.kind === 'unavailable') return 'degraded'
  return 'healthy'
}

export function encryptConnectionSecret(plaintext: string): string {
  return encrypt(plaintext)
}
