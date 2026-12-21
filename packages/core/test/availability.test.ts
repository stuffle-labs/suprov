import { describe, expect, it } from 'vitest';
import { AvailabilityTracker, availabilityEvent, isRoutable, nextProbeAt, transition, UpstreamError, type AvailabilityState } from '../src/index.js';
import { makeGateway } from './helpers.js';

const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);
const MIN = 60_000;
const at = (state: AvailabilityState['state'], extra: Partial<AvailabilityState> = {}): AvailabilityState => ({ state, since: T0, reason: 'x', source: 'response', attempt: 0, ...extra });

describe('availability: state transitions', () => {
  it('429 with a near reset → rate-limited until it; a far one → exhausted', () => {
    const rl = transition(at('available'), { kind: 'rate-limited', until: T0 + 30_000, source: 'headers', reason: '429' }, T0);
    expect(rl).toMatchObject({ state: 'rate-limited', until: T0 + 30_000, source: 'headers', since: T0 });
    const ex = transition(at('available'), { kind: 'rate-limited', until: T0 + 5 * 3_600_000, source: '429-body', reason: '429' }, T0);
    expect(ex).toMatchObject({ state: 'exhausted', until: T0 + 5 * 3_600_000, source: '429-body' });
  });

  it('429 / 402 without a reset → suspended-unknown with exponential backoff 1m → 6h', () => {
    let s = at('available');
    const untils: number[] = [];
    for (let i = 0; i < 12; i++) {
      s = transition(s, { kind: 'credits-depleted', source: 'response', reason: '402' }, T0);
      untils.push(s.until! - T0);
    }
    expect(s.state).toBe('suspended-unknown');
    expect(untils.slice(0, 4)).toEqual([MIN, 2 * MIN, 4 * MIN, 8 * MIN]);
    expect(untils.at(-1)).toBe(6 * 3_600_000);
  });

  it('a failed probe extends the suspension backoff; a credits balance recovers it', () => {
    const s1 = transition(at('available'), { kind: 'rate-limited', source: 'headers', reason: '429' }, T0);
    const s2 = transition(s1, { kind: 'probe-failed', reason: 'still 429' }, T0 + MIN);
    expect(s2).toMatchObject({ state: 'suspended-unknown', until: T0 + MIN + 2 * MIN, attempt: 2 });
    expect(transition(s2, { kind: 'credits-available', source: 'credits-api' }, T0 + 3 * MIN)).toMatchObject({ state: 'available', source: 'credits-api' });
  });

  it('server errors degrade, then open the circuit; the half-open trial succeeds back to available', () => {
    let s = at('available');
    s = transition(s, { kind: 'server-error', reason: '503' }, T0);
    expect(s).toMatchObject({ state: 'degraded', attempt: 1 });
    s = transition(s, { kind: 'server-error', reason: '503' }, T0);
    s = transition(s, { kind: 'server-error', reason: '503' }, T0);
    expect(s).toMatchObject({ state: 'failing', attempt: 3, until: T0 + 30_000 });
    expect(isRoutable(s, T0 + 1_000)).toBe(false);
    expect(isRoutable(s, T0 + 30_000)).toBe(true); // half-open
    s = transition(s, { kind: 'server-error', reason: '503' }, T0 + 30_000);
    expect(s.until! - (T0 + 30_000)).toBe(60_000); // breaker backoff doubles
    expect(transition(s, { kind: 'success' }, T0 + 99_000)).toMatchObject({ state: 'available', attempt: 0 });
  });

  it('auth-failed needs a probe or a manual reset; a success elsewhere does not silently route to it', () => {
    const s = transition(at('available'), { kind: 'auth-failed', reason: '401' }, T0);
    expect(s.state).toBe('auth-failed');
    expect(isRoutable(s, T0 + 7 * 3_600_000)).toBe(false);
    expect(nextProbeAt(s)).toBe(T0 + 6 * 3_600_000 + 2_000);
    expect(transition(s, { kind: 'probe-ok' }, T0 + 1)).toMatchObject({ state: 'available', source: 'probe' });
    expect(transition(s, { kind: 'reset' }, T0 + 1)).toMatchObject({ state: 'available', source: 'manual' });
  });

  it('a recovery probe does not clear quota states (only credits, the reset clock or a real call do)', () => {
    const s = at('exhausted', { until: T0 + 3_600_000 * 3 });
    expect(transition(s, { kind: 'probe-ok' }, T0)).toBe(s);
  });

  it('maps upstream failures to events with the announced reset (header, RetryInfo) or none', () => {
    const h = new Headers({ 'retry-after': '20' });
    expect(availabilityEvent(new UpstreamError('slow down', 'rate_limit', 429, h), T0)).toMatchObject({ kind: 'rate-limited', until: T0 + 20_000, source: 'headers' });
    const google = new UpstreamError('quota', 'rate_limit', 429, new Headers(), {}, { retryAfterMs: 37_000, window: 'minute' });
    expect(availabilityEvent(google, T0)).toMatchObject({ kind: 'rate-limited', until: T0 + 37_000, source: '429-body' });
    const reset = new Headers({ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2m59.56s', 'x-ratelimit-limit-requests': '14400' });
    expect(availabilityEvent(new UpstreamError('rl', 'rate_limit', 429, reset), T0)).toMatchObject({ until: T0 + 179_560 });
    expect(availabilityEvent(new UpstreamError('no credits', 'quota', 402), T0)).toMatchObject({ kind: 'credits-depleted' });
    expect(availabilityEvent(new UpstreamError('bad request', 'client', 400), T0)).toBeUndefined();
    expect(availabilityEvent(new UpstreamError('model forbidden', 'auth', 403), T0)).toBeUndefined(); // one model's permission, not the key
    expect(availabilityEvent(new UpstreamError('rl', 'rate_limit', 429, h), T0, 'model')).toBeUndefined(); // per-model windows live in capacity
  });
});

describe('availability: tracker', () => {
  it('rate-limited reads as available once the reset passes, and records the timeline', () => {
    const clock = { now: T0 };
    const tr = new AvailabilityTracker({ clock: () => clock.now });
    tr.observe('p', 'k', { kind: 'rate-limited', until: T0 + 30_000, source: 'headers', reason: '429' });
    expect(tr.routable('p', 'k')).toBe(false);
    clock.now += 31_000;
    expect(tr.get('p', 'k')).toMatchObject({ state: 'available', source: 'clock' });
    expect(tr.transitions('p', 'k').map((t) => t.to)).toEqual(['rate-limited', 'available']);
  });

  it('persists states and history across restarts', async () => {
    const t = await makeGateway({ providers: [] });
    try {
      const a = new AvailabilityTracker({ store: t.gw.store, clock: () => T0 });
      a.observe('p', 'k', { kind: 'credits-depleted', source: 'response', reason: '402' });
      await a.close();
      const b = new AvailabilityTracker({ store: t.gw.store, clock: () => T0 + 1 });
      await b.load();
      expect(b.get('p', 'k')).toMatchObject({ state: 'suspended-unknown', attempt: 1 });
      expect(b.transitions('p', 'k')).toHaveLength(1);
    } finally {
      await t.cleanup();
    }
  });
});
