// ============================================================
// POST /api/broadcasts/campaigns — launch a dashboard broadcast.
// Server-side, entitlement-guarded, service-role persistence.
//
//   body: {
//     name?,                       // label, optional
//     template_name,               // required
//     template_language?,          // default en_US
//     template_variables?,         // display metadata (object)
//     audience_filter?,            // display metadata (object)
//     recipients: [{ contact_id, template_params? }]  // 1..1000
//   }
//   200 → { data: { broadcast_id, status, total_recipients } }
//   403 → entitlement_exceeded (broadcasts.monthly or
//         messages.outbound.monthly reached / unresolvable)
//
// Gates, in order: (1) broadcasts.monthly campaign unit, (2)
// messages.outbound.monthly for the full recipient count. Denied ⇒
// nothing is created. meterUsage(broadcasts.monthly, 1) fires once
// per launched campaign with idempotency key `campaign:{id}` —
// campaign-level usage metering for dashboard-launched broadcasts.
// Per-message metering happens in the send path (Meta fan-out),
// as with the v1 API.
//
// The parent row + recipient rows persist atomically through
// migration 037/041/049's create_broadcast_with_recipients RPC
// (service_role only). `template_variables` + `audience_filter` are
// display metadata the RPC does not carry; they are written by a
// follow-up UPDATE and are non-fatal if it fails.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { serviceDb } from '@/lib/saas/db';
import { guardMonthly, meterUsage } from '@/lib/saas/enforce';
import { ENTITLEMENT_KEYS } from '@/lib/saas/entitlements/catalogue';

const MAX_RECIPIENTS = 1000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Request body must be a JSON object' },
        { status: 400 },
      );
    }

    const templateName = cleanString(body.template_name, 512);
    if (!templateName) {
      return NextResponse.json(
        { error: "'template_name' is required" },
        { status: 400 },
      );
    }

    // ── Validate + de-duplicate recipients (order preserved) ─────
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    if (rawRecipients.length === 0) {
      return NextResponse.json(
        { error: "'recipients' must be a non-empty array" },
        { status: 400 },
      );
    }
    if (rawRecipients.length > MAX_RECIPIENTS) {
      return NextResponse.json(
        { error: `A broadcast is capped at ${MAX_RECIPIENTS} recipients per campaign` },
        { status: 400 },
      );
    }

    const seen = new Set<string>();
    const recipients: { contact_id: string; template_params: string[] }[] = [];
    for (const raw of rawRecipients) {
      if (!raw || typeof raw !== 'object') {
        return NextResponse.json(
          { error: 'Each recipient needs a contact_id' },
          { status: 400 },
        );
      }
      const r = raw as Record<string, unknown>;
      const contactId = cleanString(r.contact_id, 36);
      if (!contactId || !UUID_RE.test(contactId)) {
        return NextResponse.json(
          { error: 'Each recipient needs a valid contact_id (UUID)' },
          { status: 400 },
        );
      }
      if (seen.has(contactId)) continue; // one message per contact per campaign
      seen.add(contactId);
      const params = Array.isArray(r.template_params)
        ? r.template_params
            .filter((p): p is string => typeof p === 'string')
            .slice(0, 20)
        : [];
      recipients.push({ contact_id: contactId, template_params: params });
    }

    const db = serviceDb();

    // ── Verify every contact belongs to this account ─────────────
    const ids = recipients.map((r) => r.contact_id);
    const { data: ownedRows, error: ownedErr } = await db
      .from('contacts')
      .select('id')
      .eq('account_id', ctx.accountId)
      .in('id', ids);
    if (ownedErr) {
      console.error('[broadcasts/campaigns] ownership check failed', ownedErr.message);
      return NextResponse.json({ error: 'Failed to validate recipients' }, { status: 500 });
    }
    const owned = new Set((ownedRows ?? []).map((r) => r.id as string));
    if (owned.size !== ids.length) {
      return NextResponse.json(
        { error: 'One or more recipients do not belong to this organization' },
        { status: 400 },
      );
    }

    // ── Entitlement gates ────────────────────────────────────────
    const campaignGate = await guardMonthly(
      ctx.accountId,
      ENTITLEMENT_KEYS.broadcastsMonthly,
      1,
      'broadcast',
    );
    if (!campaignGate.allowed) return campaignGate.response;

    const messageGate = await guardMonthly(
      ctx.accountId,
      ENTITLEMENT_KEYS.messagesOutboundMonthly,
      recipients.length,
      'broadcast',
    );
    if (!messageGate.allowed) return messageGate.response;

    // ── Persist parent + recipients atomically (037/041/049) ─────
    const name = cleanString(body.name, 300);
    const templateLanguage = cleanString(body.template_language, 20) ?? 'en_US';
    const { data: createdRows, error: createErr } = await db.rpc(
      'create_broadcast_with_recipients',
      {
        p_account_id: ctx.accountId,
        p_user_id: ctx.userId,
        p_name: name || `Broadcast (${templateName})`,
        p_template_name: templateName,
        p_template_language: templateLanguage,
        p_total_recipients: recipients.length,
        p_contact_ids: recipients.map((r) => r.contact_id),
        p_template_params: recipients.map((r) => r.template_params),
      },
    );
    if (createErr || !createdRows || createdRows.length === 0) {
      console.error('[broadcasts/campaigns] create failed', createErr);
      return NextResponse.json(
        { error: 'Failed to create broadcast' },
        { status: 500 },
      );
    }

    const broadcastId = createdRows[0].broadcast_id as string;

    // Campaign-level metering — one unit of broadcasts.monthly per
    // launched campaign. Fire-and-forget; never fails the request.
    meterUsage(
      ctx.accountId,
      ENTITLEMENT_KEYS.broadcastsMonthly,
      1,
      'broadcast',
      `campaign:${broadcastId}`,
    );

    // Display metadata the RPC does not carry. Non-fatal on error.
    const display: Record<string, unknown> = {};
    if (body.template_variables && typeof body.template_variables === 'object') {
      display.template_variables = body.template_variables;
    }
    if (body.audience_filter && typeof body.audience_filter === 'object') {
      display.audience_filter = body.audience_filter;
    }
    if (Object.keys(display).length > 0) {
      const { error: metaErr } = await db
        .from('broadcasts')
        .update(display)
        .eq('id', broadcastId);
      if (metaErr) {
        console.warn('[broadcasts/campaigns] display metadata update failed', metaErr.message);
      }
    }

    return NextResponse.json(
      {
        data: {
          broadcast_id: broadcastId,
          status: 'sending',
          total_recipients: recipients.length,
        },
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
