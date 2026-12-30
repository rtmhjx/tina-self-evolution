/** The complete wire format. The app's retry file and the collector use this same decoder. */
export const COUNTERS = [
  'sessions', 'usageRecords', 'tokensIn', 'tokensOut', 'tokensCached',
  'failedRecords', 'toolCalls', 'toolFailures', 'runtimeErrors',
] as const;
export type Counter = typeof COUNTERS[number];
export type Day = { date: string } & Record<Counter, number>;
export interface Report { installId: string; days: Day[] }

const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ONE_DAY = 86_400_000;
export const RETRY_DAYS = 30;
export const DAILY_LIMIT = 1_000_000_000_000;

export function emptyDay(date: string): Day {
  return { date, ...Object.fromEntries(COUNTERS.map((key) => [key, 0])) } as Day;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function currentDate(date: string, now: number): boolean {
  const start = Date.parse(date);
  return Number.isFinite(start) && date === utcDay(start)
    && date <= utcDay(now) && date >= utcDay(now - (RETRY_DAYS - 1) * ONE_DAY);
}

/** Unknown fields invalidate the whole batch. No event text or arbitrary metric names are accepted. */
export function decodeReport(body: unknown): Report | null {
  if (!exact(body, ['installId', 'days']) || typeof body.installId !== 'string' || !INSTALL_ID.test(body.installId)
    || !Array.isArray(body.days) || !body.days.length || body.days.length > RETRY_DAYS) return null;
  const days: Day[] = [];
  for (const row of body.days) {
    if (!exact(row, ['date', ...COUNTERS]) || typeof row.date !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || days.some((day) => day.date === row.date)) return null;
    const day = emptyDay(row.date);
    for (const key of COUNTERS) {
      const n = row[key];
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > DAILY_LIMIT) return null;
      day[key] = n;
    }
    if (day.failedRecords > day.usageRecords || day.toolFailures > day.toolCalls) return null;
    days.push(day);
  }
  return { installId: body.installId, days };
}
