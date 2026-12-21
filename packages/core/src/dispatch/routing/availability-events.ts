import type { AvailabilityEvent } from '../../capacity/availability.js';
import { harvestHeaders } from '../../capacity/headers.js';
import type { FailureKind, UpstreamError } from '../protocol/types.js';

/**
 * When the provider says the limit lifts: retry-after (header), a zeroed window's reset (header), or a
 * google.rpc RetryInfo delay (429 body). Undefined when it does not say.
 */
export function announcedReset(e: UpstreamError, now: number): { until?: number; source: 'headers' | '429-body' } {
  const snap = harvestHeaders(e.headers, now);
  if (snap.retryAfterMs !== undefined) return { until: now + snap.retryAfterMs, source: 'headers' };
  const zeroed = snap.windows.filter((w) => w.remaining === 0 && w.resetAt && w.resetAt > now).sort((a, b) => b.resetAt! - a.resetAt!)[0];
  if (zeroed) return { until: zeroed.resetAt, source: 'headers' };
  if (e.quotaHint?.retryAfterMs !== undefined) return { until: now + e.quotaHint.retryAfterMs, source: '429-body' };
  return { source: e.quotaHint ? '429-body' : 'headers' };
}

const short = (e: UpstreamError) => `${e.status || e.kind}: ${e.message.slice(0, 160)}`;

/** Upstream failure kind → availability event (a table; kinds absent here, e.g. client errors, change nothing). */
const EVENTS: Partial<Record<FailureKind, (e: UpstreamError, now: number) => AvailabilityEvent>> = {
  rate_limit: (e, now) => ({ kind: 'rate-limited', ...announcedReset(e, now), reason: `rate limited (${short(e)})` }),
  quota: (e, now) => ({ kind: 'credits-depleted', ...announcedReset(e, now), reason: `credits depleted (${short(e)})` }),
  server: (e) => ({ kind: 'server-error', reason: short(e) }),
  network: (e) => ({ kind: 'server-error', reason: short(e) }),
  timeout: (e) => ({ kind: 'server-error', reason: short(e) }),
  auth: (e) => ({ kind: 'auth-failed', reason: `credential refused (${short(e)})` }),
};

/**
 * Failures that say something about the whole key, not one model: a 403 may be one model's permission, and a 429
 * on a provider whose limits are per model is that model's window (the capacity engine tracks it per scope).
 */
const KEY_WIDE: Partial<Record<FailureKind, (e: UpstreamError, limitScope: 'key' | 'model') => boolean>> = {
  auth: (e) => e.status === 401,
  rate_limit: (_e, scope) => scope === 'key',
};

export function availabilityEvent(e: UpstreamError, now: number, limitScope: 'key' | 'model' = 'key'): AvailabilityEvent | undefined {
  if (KEY_WIDE[e.kind] && !KEY_WIDE[e.kind]!(e, limitScope)) return undefined;
  return EVENTS[e.kind]?.(e, now);
}
