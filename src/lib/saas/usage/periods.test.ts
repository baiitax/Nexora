import { describe, expect, it } from 'vitest';

import {
  currentMonthLabel,
  currentMonthPeriodEnd,
  currentMonthPeriodStart,
} from './periods';

describe('UTC month periods', () => {
  it('truncates to the first of the UTC month', () => {
    // 2026-11-29T23:30:00Z is November in Lagos (UTC+1) too, but test the math directly.
    expect(currentMonthPeriodStart(new Date('2026-11-29T12:00:00Z'))).toBe(
      '2026-11-01T00:00:00.000Z',
    );
    expect(currentMonthPeriodStart(new Date('2026-01-01T00:00:00Z'))).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });

  it('end is the first of the following month, crossing year boundaries', () => {
    expect(currentMonthPeriodEnd(new Date('2026-11-29T12:00:00Z'))).toBe(
      '2026-12-01T00:00:00.000Z',
    );
    expect(currentMonthPeriodEnd(new Date('2026-12-15T12:00:00Z'))).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });

  it('label is YYYY-MM in UTC', () => {
    expect(currentMonthLabel(new Date('2026-11-29T12:00:00Z'))).toBe('2026-11');
    expect(currentMonthLabel(new Date('2026-01-05T12:00:00Z'))).toBe('2026-01');
  });
});
