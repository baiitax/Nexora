import { describe, expect, it } from 'vitest';

import { capacityDecision } from './limits';
import type { ResolvedEntitlement } from '../types';

const limited = (limit: number | null, source: ResolvedEntitlement['source'] = 'plan'): ResolvedEntitlement => ({
  key: 'contacts.max',
  kind: 'limit',
  value: { limit },
  source,
});

describe('capacityDecision', () => {
  it('allows when current + requesting <= limit', () => {
    const d = capacityDecision(limited(5), 4, 1);
    expect(d.allowed).toBe(true);
    expect(d.remaining).toBe(1);
  });
  it('denies when current + requesting > limit', () => {
    const d = capacityDecision(limited(5), 5, 1);
    expect(d.allowed).toBe(false);
    expect(d.remaining).toBe(0);
  });
  it('a zero limit denies everything requesting >= 1', () => {
    expect(capacityDecision(limited(0), 0, 1).allowed).toBe(false);
  });
  it('null limit is unlimited', () => {
    const d = capacityDecision(limited(null), 999_999, 10);
    expect(d.allowed).toBe(true);
    expect(d.remaining).toBeNull();
  });
  it('a full batch request is denied atomically against the limit', () => {
    const d = capacityDecision(limited(10), 9, 2);
    expect(d.allowed).toBe(false);
  });
  it('propagates the deny source for observability', () => {
    expect(capacityDecision(limited(0, 'none'), 0, 1).source).toBe('none');
  });
});
