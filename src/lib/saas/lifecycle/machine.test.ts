import { describe, expect, it } from 'vitest';

import { ALLOWED_TRANSITIONS, canTransition, grantsAccess } from './machine';
import { SUBSCRIPTION_STATUSES } from '../types';

describe('subscription status machine', () => {
  it('covers every status in the catalogue', () => {
    for (const s of SUBSCRIPTION_STATUSES) {
      expect(ALLOWED_TRANSITIONS[s], `missing transitions for ${s}`).toBeDefined();
    }
  });

  it('allows the happy paths', () => {
    expect(canTransition('trialing', 'active')).toBe(true);
    expect(canTransition('trialing', 'expired')).toBe(true);
    expect(canTransition('active', 'past_due')).toBe(true);
    expect(canTransition('past_due', 'active')).toBe(true);
    expect(canTransition('grace', 'suspended')).toBe(true);
    expect(canTransition('suspended', 'active')).toBe(true);
  });

  it('forbids skipping and time travel', () => {
    expect(canTransition('trialing', 'suspended')).toBe(false);
    expect(canTransition('trialing', 'past_due')).toBe(false);
    expect(canTransition('expired', 'past_due')).toBe(false);
    expect(canTransition('canceled', 'trialing')).toBe(false);
    expect(canTransition('active', 'trialing')).toBe(false);
    expect(canTransition('active', 'expired')).toBe(false);
  });

  it('canceled/expired can only be revived explicitly to active', () => {
    expect(canTransition('canceled', 'active')).toBe(true);
    expect(canTransition('expired', 'active')).toBe(true);
    expect(canTransition('expired', 'trialing')).toBe(true);
    expect(canTransition('canceled', 'expired')).toBe(false);
  });

  it('grantsAccess only for live statuses', () => {
    expect(grantsAccess('trialing')).toBe(true);
    expect(grantsAccess('active')).toBe(true);
    expect(grantsAccess('past_due')).toBe(true);
    expect(grantsAccess('grace')).toBe(true);
    expect(grantsAccess('suspended')).toBe(false);
    expect(grantsAccess('canceled')).toBe(false);
    expect(grantsAccess('expired')).toBe(false);
    expect(grantsAccess(null)).toBe(false);
  });
});
