// ============================================================
// Outbound-allowance gate for the autonomous send engines
// (Flows runner, Automations engine, AI auto-reply).
//
// These sends happen outside any user-facing request, triggered by
// cron / inbound webhooks. Inbound ingestion is never gated — but an
// org out of outbound allowance must not keep blasting the customer:
// the engine step fails closed with a recognizable error and the
// thread waits for a human / an admin to raise the plan.
//
// Call sites: assert BEFORE resolving Meta credentials (cheap deny),
// meter AFTER Meta accepts the message (1 outbound message unit).
// ============================================================

import { randomUUID } from 'node:crypto';

import { ENTITLEMENT_KEYS } from './entitlements/catalogue';
import { guardMonthly, meterUsage } from './enforce';

export const OUTBOUND_ALLOWANCE_ERROR =
  'Outbound monthly message allowance exhausted for this organization’s plan';

/** Throws `Error(OUTBOUND_ALLOWANCE_ERROR)` when the allowance is gone. */
export async function assertEngineOutboundAllowance(
  accountId: string,
  source: string,
): Promise<void> {
  const gate = await guardMonthly(
    accountId,
    ENTITLEMENT_KEYS.messagesOutboundMonthly,
    1,
    source,
  );
  if (!gate.allowed) {
    throw new Error(OUTBOUND_ALLOWANCE_ERROR);
  }
}

/** Fire-and-forget metering for one accepted outbound message. */
export function meterEngineOutbound(accountId: string, source: string): void {
  meterUsage(
    accountId,
    ENTITLEMENT_KEYS.messagesOutboundMonthly,
    1,
    source,
    `engine:${source}:${randomUUID()}`,
  );
}
