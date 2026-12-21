export type Clock = () => number;
export const systemClock: Clock = () => Date.now();

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

function parts(tz: string, ms: number): { y: number; m: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const x of dtf(tz).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** Offset of `tz` from UTC at instant `ms`, in milliseconds (positive east of UTC). */
export function tzOffsetMs(tz: string, ms: number): number {
  if (tz === 'UTC') return 0;
  const p = parts(tz, ms);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Calendar day identifier (YYYY-MM-DD) of instant `ms` in `tz`. */
export function dayKey(ms: number, tz = 'UTC'): string {
  const p = tz === 'UTC' ? utcParts(ms) : parts(tz, ms);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Calendar month identifier (YYYY-MM) of instant `ms` in `tz`. */
export function monthKey(ms: number, tz = 'UTC'): string {
  return dayKey(ms, tz).slice(0, 7);
}

function utcParts(ms: number) {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: 0, mi: 0, s: 0 };
}

/** Converts a wall-clock time in `tz` to a UTC instant. Handles DST by re-checking the offset. */
export function zonedToUtc(tz: string, y: number, m: number, d: number, h = 0, mi = 0): number {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let ms = guess - tzOffsetMs(tz, guess);
  const off2 = tzOffsetMs(tz, ms);
  ms = guess - off2;
  return ms;
}

/** Next local midnight in `tz` strictly after `ms`. */
export function nextMidnight(ms: number, tz = 'UTC'): number {
  const p = tz === 'UTC' ? utcParts(ms) : parts(tz, ms);
  return zonedToUtc(tz, p.y, p.m, p.d + 1);
}

/** Start of the next calendar month in `tz` strictly after `ms`. */
export function nextMonthStart(ms: number, tz = 'UTC'): number {
  const p = tz === 'UTC' ? utcParts(ms) : parts(tz, ms);
  return zonedToUtc(tz, p.y, p.m + 1, 1);
}

/**
 * Parses provider reset/duration strings into milliseconds from now.
 * Accepts "1m30.5s", "6m0s", "250ms", "2h", "30" (seconds), "1.5".
 */
export function parseDurationMs(v: string | null | undefined): number | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  if (!s) return undefined;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s) * 1000);
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = '';
  for (const m of s.matchAll(re)) {
    const n = parseFloat(m[1]);
    matched += m[0];
    total += m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60_000 : n * 3_600_000;
  }
  if (matched.length !== s.replace(/\s+/g, '').length) return undefined;
  return Math.round(total);
}

/**
 * Parses a reset value that may be a duration ("20s"), an epoch (seconds or ms) or an ISO date.
 * Returns an absolute epoch-ms instant.
 */
export function parseResetInstant(v: string | null | undefined, now: number): number | undefined {
  if (v == null || v === '') return undefined;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = parseFloat(s);
    if (n > 1e12) return Math.round(n); // epoch ms
    if (n > 1e9) return Math.round(n * 1000); // epoch seconds
    return now + Math.round(n * 1000); // relative seconds
  }
  const d = parseDurationMs(s);
  if (d !== undefined) return now + d;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
}

/** Parses a Retry-After header (seconds or HTTP date) into ms. */
export function parseRetryAfterMs(v: string | null | undefined, now: number): number | undefined {
  if (v == null || v === '') return undefined;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s) * 1000);
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}
