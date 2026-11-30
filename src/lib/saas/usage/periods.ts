// ============================================================
// UTC month periods. Counters and limit checks agree on the
// calendar month in UTC; local time is never consulted.
// ============================================================

export function currentMonthPeriodStart(now: Date = new Date()): string {
  // Pin to UTC: shift into UTC wall-clock, truncate, shift back.
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  return start.toISOString();
}

export function currentMonthPeriodEnd(now: Date = new Date()): string {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return end.toISOString();
}

/** Human label like `2026-11` (UTC). */
export function currentMonthLabel(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}
