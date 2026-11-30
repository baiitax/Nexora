// ============================================================
// AI entitlement composition: one call to gate a generation.
// Capability (ai.enabled) first, then the monthly credit meter.
// Credit unit: 1 generation = 1 credit (fixture cost model —
// token-weighted credits are an open commercial decision).
// ============================================================

import { randomUUID } from 'node:crypto';

import { ENTITLEMENT_KEYS } from './entitlements/catalogue';
import { guardCapability, guardMonthly, meterUsage, type GateResult } from './enforce';

export async function guardAiGeneration(accountId: string): Promise<GateResult> {
  const capability = await guardCapability(accountId, ENTITLEMENT_KEYS.aiEnabled);
  if (!capability.allowed) return capability;
  return guardMonthly(accountId, ENTITLEMENT_KEYS.aiCreditsMonthly, 1, 'ai');
}

export function meterAiGeneration(
  accountId: string,
  source: string,
  idempotencyKey?: string,
): void {
  meterUsage(
    accountId,
    ENTITLEMENT_KEYS.aiCreditsMonthly,
    1,
    source,
    idempotencyKey ?? `ai:${randomUUID()}`,
  );
}
