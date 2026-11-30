// ============================================================
// Entitlement catalogue — the stable, compile-time mirror of
// `entitlement_definitions` (063). Application code MUST reference
// these constants; the database catalogue is authoritative for
// existence/kind, this module is authoritative for keys.
//
// Adding a key here without a matching DB row (or vice versa) is a
// bug the verifier (supabase/ci/verify-phase03.mjs) catches.
// ============================================================

export const ENTITLEMENT_KEYS = {
  whatsappConnectionsMax: 'whatsapp.connections.max',
  teamSeatsMax: 'team.seats.max',
  contactsMax: 'contacts.max',
  messagesOutboundMonthly: 'messages.outbound.monthly',
  broadcastsMonthly: 'broadcasts.monthly',
  aiCreditsMonthly: 'ai.credits.monthly',
  automationsActiveMax: 'automations.active.max',
  apiCallsMonthly: 'api.calls.monthly',
  apiAccess: 'api.access',
  aiEnabled: 'ai.enabled',
  flowsEnabled: 'flows.enabled',
} as const;

export type EntitlementKey = (typeof ENTITLEMENT_KEYS)[keyof typeof ENTITLEMENT_KEYS];

export const ENTITLEMENT_KINDS: Record<EntitlementKey, 'limit' | 'capability'> = {
  [ENTITLEMENT_KEYS.whatsappConnectionsMax]: 'limit',
  [ENTITLEMENT_KEYS.teamSeatsMax]: 'limit',
  [ENTITLEMENT_KEYS.contactsMax]: 'limit',
  [ENTITLEMENT_KEYS.messagesOutboundMonthly]: 'limit',
  [ENTITLEMENT_KEYS.broadcastsMonthly]: 'limit',
  [ENTITLEMENT_KEYS.aiCreditsMonthly]: 'limit',
  [ENTITLEMENT_KEYS.automationsActiveMax]: 'limit',
  [ENTITLEMENT_KEYS.apiCallsMonthly]: 'limit',
  [ENTITLEMENT_KEYS.apiAccess]: 'capability',
  [ENTITLEMENT_KEYS.aiEnabled]: 'capability',
  [ENTITLEMENT_KEYS.flowsEnabled]: 'capability',
};

/** Default-deny values: what an org with no resolvable subscription gets. */
export function denyAllValue(kind: 'limit' | 'capability') {
  return kind === 'limit' ? { limit: 0 } : { enabled: false };
}
