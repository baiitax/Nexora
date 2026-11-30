import { describe, expect, it } from 'vitest';

import { combineEntitlements, parseCapabilityValue, parseLimitValue } from './resolve';
import { ENTITLEMENT_KEYS, denyAllValue } from './catalogue';

describe('parseLimitValue', () => {
  it('parses numeric limits, including zero', () => {
    expect(parseLimitValue({ limit: 0 })).toEqual({ limit: 0 });
    expect(parseLimitValue({ limit: 42 })).toEqual({ limit: 42 });
  });
  it('treats explicit null as unlimited', () => {
    expect(parseLimitValue({ limit: null })).toEqual({ limit: null });
  });
  it('rejects garbage', () => {
    for (const bad of [null, undefined, 'x', 5, { limit: '5' }, { limit: 1.5 }, { limit: -1 }, {}]) {
      expect(parseLimitValue(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('parseCapabilityValue', () => {
  it('parses booleans only', () => {
    expect(parseCapabilityValue({ enabled: true })).toEqual({ enabled: true });
    expect(parseCapabilityValue({ enabled: false })).toEqual({ enabled: false });
    expect(parseCapabilityValue({ enabled: 'yes' })).toBeNull();
    expect(parseCapabilityValue(null)).toBeNull();
  });
});

describe('combineEntitlements — default deny', () => {
  it('denies everything when there is no subscription and no override', () => {
    const out = combineEntitlements(null, []);
    for (const key of Object.values(ENTITLEMENT_KEYS)) {
      expect(out[key].source).toBe('none');
      const v = out[key].value as { limit?: number | null; enabled?: boolean };
      if ('limit' in v) expect(v.limit).toBe(0);
      else expect(v.enabled).toBe(false);
    }
  });

  it('keeps catalogue shape stable for denyAllValue', () => {
    expect(denyAllValue('limit')).toEqual({ limit: 0 });
    expect(denyAllValue('capability')).toEqual({ enabled: false });
  });
});

describe('combineEntitlements — plan values', () => {
  it('applies plan values and marks source plan', () => {
    const out = combineEntitlements(
      {
        [ENTITLEMENT_KEYS.messagesOutboundMonthly]: { limit: 1000 },
        [ENTITLEMENT_KEYS.apiAccess]: { enabled: true },
      },
      [],
    );
    expect(out[ENTITLEMENT_KEYS.messagesOutboundMonthly]).toMatchObject({
      value: { limit: 1000 },
      source: 'plan',
    });
    expect(out[ENTITLEMENT_KEYS.apiAccess]).toMatchObject({
      value: { enabled: true },
      source: 'plan',
    });
    // Untouched keys still deny.
    expect(out[ENTITLEMENT_KEYS.contactsMax].source).toBe('none');
  });

  it('treats explicit null limit as unlimited', () => {
    const out = combineEntitlements(
      { [ENTITLEMENT_KEYS.contactsMax]: { limit: null } },
      [],
    );
    expect(out[ENTITLEMENT_KEYS.contactsMax].value).toEqual({ limit: null });
  });

  it('marks malformed plan values invalid and denies them', () => {
    const out = combineEntitlements(
      { [ENTITLEMENT_KEYS.contactsMax]: { limit: 'lots' } },
      [],
    );
    expect(out[ENTITLEMENT_KEYS.contactsMax]).toMatchObject({
      value: { limit: 0 },
      source: 'invalid',
    });
  });
});

describe('combineEntitlements — overrides win', () => {
  it('override beats plan, including unlimited over a cap', () => {
    const out = combineEntitlements(
      { [ENTITLEMENT_KEYS.messagesOutboundMonthly]: { limit: 10 } },
      [
        {
          entitlement_key: ENTITLEMENT_KEYS.messagesOutboundMonthly,
          value: { limit: null },
          active: true,
        },
      ],
    );
    expect(out[ENTITLEMENT_KEYS.messagesOutboundMonthly]).toMatchObject({
      value: { limit: null },
      source: 'override',
    });
  });

  it('inactive overrides are ignored', () => {
    const out = combineEntitlements(
      { [ENTITLEMENT_KEYS.messagesOutboundMonthly]: { limit: 10 } },
      [
        {
          entitlement_key: ENTITLEMENT_KEYS.messagesOutboundMonthly,
          value: { limit: null },
          active: false,
        },
      ],
    );
    expect(out[ENTITLEMENT_KEYS.messagesOutboundMonthly]).toMatchObject({
      value: { limit: 10 },
      source: 'plan',
    });
  });

  it('malformed active override denies rather than falls back to plan', () => {
    const out = combineEntitlements(
      { [ENTITLEMENT_KEYS.aiCreditsMonthly]: { limit: 500 } },
      [
        {
          entitlement_key: ENTITLEMENT_KEYS.aiCreditsMonthly,
          value: { bogus: true },
          active: true,
        },
      ],
    );
    expect(out[ENTITLEMENT_KEYS.aiCreditsMonthly]).toMatchObject({
      value: { limit: 0 },
      source: 'invalid',
    });
  });
});
