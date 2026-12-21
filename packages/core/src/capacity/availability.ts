import type { Store } from '../store/store.js';
import { systemClock, type Clock } from '../util/time.js';

/**
 * Provider availability per (provider, key): a small state machine driven by observed responses, credit probes and
 * recovery probes. Transitions are a strategy table keyed by event kind (no if/else ladders); every state carries
 * `since`, `until?`, `reason` and `source`, and the whole table is persisted so restarts keep it.
 *
 *   available ─ 5xx/timeout ─▶ degraded ─ N in a row ─▶ failing (circuit open, half-open after `until`)
 *   any ─ 429 with a reset ─▶ rate-limited (≤ 1 h) | exhausted (> 1 h)
 *   any ─ 429/402 without a reset ─▶ suspended-unknown (probe backoff 1 m … 6 h)
 *   any ─ 401/403 ─▶ auth-failed (manual action; probed every 6 h)
 *   success / credits back / recovery probe ─▶ available
 */
export const AVAILABILITY_STATES = ['available', 'degraded', 'rate-limited', 'exhausted', 'suspended-unknown', 'failing', 'auth-failed'] as const;
export type AvailabilityStateName = (typeof AVAILABILITY_STATES)[number];

/** Where the evidence for a state came from. */
export type AvailabilitySource = 'credits-api' | 'headers' | '429-body' | 'probe' | 'response' | 'clock' | 'manual';

export interface AvailabilityState {
  state: AvailabilityStateName;
  since: number;
  /** When the state is expected to end (reset, refill, next half-open trial or next probe). */
  until?: number;
  reason: string;
  source: AvailabilitySource;
  /** Consecutive failures (circuit breaker) or backoff step (suspended-unknown). */
  attempt: number;
  lastProbeAt?: number;
  lastProbeOk?: boolean;
}

export interface AvailabilityTransition {
  at: number;
  from: AvailabilityStateName;
  to: AvailabilityStateName;
  reason: string;
  source: AvailabilitySource;
  until?: number;
}

export type AvailabilityEvent =
  | { kind: 'success'; source?: AvailabilitySource }
  /** 429. `until` is known only when the provider said when (retry-after, reset header, RetryInfo). */
  | { kind: 'rate-limited'; until?: number; source: AvailabilitySource; reason: string }
  /** 402 / insufficient credits / a credits API reporting zero. */
  | { kind: 'credits-depleted'; until?: number; source: AvailabilitySource; reason: string }
  /** A credits API reports a positive balance. */
  | { kind: 'credits-available'; source: AvailabilitySource }
  | { kind: 'server-error'; source?: AvailabilitySource; reason: string }
  | { kind: 'auth-failed'; source?: AvailabilitySource; reason: string }
  | { kind: 'probe-ok'; source?: AvailabilitySource }
  | { kind: 'probe-failed'; source?: AvailabilitySource; reason: string }
  | { kind: 'reset'; reason?: string };

export interface AvailabilityTuning {
  /** Rate-limit resets further away than this are `exhausted`, not `rate-limited`. */
  rateWindowMs: number;
  /** suspended-unknown probe backoff: base doubling up to max. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Consecutive server errors that open the circuit. */
  failAfter: number;
  breakerBaseMs: number;
  breakerMaxMs: number;
  /** auth-failed keys are re-probed this often. */
  authProbeMs: number;
  historyMs: number;
  historyMax: number;
}

export const DEFAULT_AVAILABILITY_TUNING: AvailabilityTuning = {
  rateWindowMs: 3_600_000,
  backoffBaseMs: 60_000,
  backoffMaxMs: 6 * 3_600_000,
  failAfter: 3,
  breakerBaseMs: 30_000,
  breakerMaxMs: 15 * 60_000,
  authProbeMs: 6 * 3_600_000,
  historyMs: 86_400_000,
  historyMax: 200,
};

export const backoffMs = (attempt: number, base: number, max: number) => Math.min(max, base * 2 ** Math.max(0, attempt - 1));

type Next = Omit<AvailabilityState, 'since' | 'lastProbeAt' | 'lastProbeOk'> | undefined;
type Rule<E extends AvailabilityEvent['kind']> = (cur: AvailabilityState, e: Extract<AvailabilityEvent, { kind: E }>, now: number, t: AvailabilityTuning) => Next;

const AVAILABLE = (source: AvailabilitySource, reason: string): Next => ({ state: 'available', reason, source, attempt: 0 });

/** States a recovery probe (a successful models listing) may clear; quota states need credits or a real call. */
const PROBE_RECOVERS: ReadonlySet<AvailabilityStateName> = new Set(['degraded', 'failing', 'auth-failed']);
/** States a positive credits balance clears. */
const CREDITS_RECOVER: ReadonlySet<AvailabilityStateName> = new Set(['exhausted', 'suspended-unknown']);
/** States whose `until` is a backoff that a failed probe extends. */
const BACKOFF_ON_PROBE_FAIL: Partial<Record<AvailabilityStateName, (cur: AvailabilityState, now: number, t: AvailabilityTuning) => number>> = {
  'suspended-unknown': (cur, now, t) => now + backoffMs(cur.attempt + 1, t.backoffBaseMs, t.backoffMaxMs),
  failing: (cur, now, t) => now + backoffMs(cur.attempt + 1 - t.failAfter + 1, t.breakerBaseMs, t.breakerMaxMs),
};

/** Suspension with backoff: re-entering from suspended-unknown advances the step, otherwise it starts at 1. */
const suspend = (cur: AvailabilityState, now: number, t: AvailabilityTuning, source: AvailabilitySource, reason: string): Next => {
  const attempt = cur.state === 'suspended-unknown' ? cur.attempt + 1 : 1;
  return { state: 'suspended-unknown', until: now + backoffMs(attempt, t.backoffBaseMs, t.backoffMaxMs), reason: `${reason}; no reset given, probing with backoff`, source, attempt };
};

const RULES: { [E in AvailabilityEvent['kind']]: Rule<E> } = {
  success: (cur, e) => (cur.state === 'available' && cur.attempt === 0 ? undefined : AVAILABLE(e.source ?? 'response', 'request succeeded')),
  'rate-limited': (cur, e, now, t) =>
    e.until && e.until > now
      ? { state: e.until - now <= t.rateWindowMs ? 'rate-limited' : 'exhausted', until: e.until, reason: e.reason, source: e.source, attempt: 0 }
      : suspend(cur, now, t, e.source, e.reason),
  'credits-depleted': (cur, e, now, t) => (e.until && e.until > now ? { state: 'exhausted', until: e.until, reason: e.reason, source: e.source, attempt: 0 } : suspend(cur, now, t, e.source, e.reason)),
  'credits-available': (cur, e) => (CREDITS_RECOVER.has(cur.state) ? AVAILABLE(e.source, 'credits available again') : undefined),
  'server-error': (cur, e, now, t) => {
    const attempt = (cur.state === 'degraded' || cur.state === 'failing' ? cur.attempt : 0) + 1;
    const open = attempt >= t.failAfter;
    return open
      ? { state: 'failing', until: now + backoffMs(attempt - t.failAfter + 1, t.breakerBaseMs, t.breakerMaxMs), reason: `circuit open after ${attempt} failures: ${e.reason}`, source: e.source ?? 'response', attempt }
      : { state: 'degraded', reason: e.reason, source: e.source ?? 'response', attempt };
  },
  'auth-failed': (_cur, e, now, t) => ({ state: 'auth-failed', until: now + t.authProbeMs, reason: `${e.reason} (check or replace the key)`, source: e.source ?? 'response', attempt: 0 }),
  'probe-ok': (cur, e) => (PROBE_RECOVERS.has(cur.state) ? AVAILABLE(e.source ?? 'probe', 'recovery probe succeeded') : undefined),
  'probe-failed': (cur, e, now, t) => {
    const extend = BACKOFF_ON_PROBE_FAIL[cur.state];
    return extend ? { ...cur, until: extend(cur, now, t), reason: `${cur.reason.split('; probe:')[0]}; probe: ${e.reason}`, attempt: cur.attempt + 1 } : undefined;
  },
  reset: (_cur, e) => AVAILABLE('manual', e.reason ?? 'reset by operator'),
};

/** Pure transition: the next state for an event, or the current one when the event changes nothing. */
export function transition(cur: AvailabilityState, e: AvailabilityEvent, now: number, t: AvailabilityTuning = DEFAULT_AVAILABILITY_TUNING): AvailabilityState {
  const next = (RULES[e.kind] as Rule<typeof e.kind>)(cur, e as never, now, t);
  if (!next) return cur;
  const sameState = next.state === cur.state;
  return { ...next, since: sameState ? cur.since : now, lastProbeAt: cur.lastProbeAt, lastProbeOk: cur.lastProbeOk };
}

/** Whether routing may send traffic: windows that passed are half-open trials; auth failures wait for a probe. */
const ROUTABLE: Record<AvailabilityStateName, (s: AvailabilityState, now: number) => boolean> = {
  available: () => true,
  degraded: () => true,
  'rate-limited': (s, now) => !s.until || s.until <= now,
  exhausted: (s, now) => !s.until || s.until <= now,
  'suspended-unknown': (s, now) => !s.until || s.until <= now,
  failing: (s, now) => !s.until || s.until <= now,
  'auth-failed': () => false,
};

export function isRoutable(s: AvailabilityState | undefined, now: number): boolean {
  return !s || ROUTABLE[s.state](s, now);
}

/** When the poller should look at this target next (just after the reset / backoff), if the state asks for it. */
export function nextProbeAt(s: AvailabilityState | undefined): number | undefined {
  return s && s.state !== 'available' && s.state !== 'degraded' && s.until ? s.until + 2_000 : undefined;
}

const initial = (now: number): AvailabilityState => ({ state: 'available', since: now, reason: 'no failures observed', source: 'clock', attempt: 0 });

/** States that end by themselves at `until` (a known reset): they read as available afterwards. */
const SELF_EXPIRING: ReadonlySet<AvailabilityStateName> = new Set(['rate-limited', 'exhausted']);

const STORE_KEY = 'capacity:availability';

export interface AvailabilityEntry extends AvailabilityState {
  providerId: string;
  keyId: string;
}

/** Holds the state machine per (provider, key), its 24 h transition history, and persists both. */
export class AvailabilityTracker {
  private readonly states = new Map<string, AvailabilityState>();
  private readonly history = new Map<string, AvailabilityTransition[]>();
  private readonly clock: Clock;
  private readonly tuning: AvailabilityTuning;
  private timer?: NodeJS.Timeout;
  private readonly listeners: Array<(providerId: string, keyId: string, t: AvailabilityTransition) => void> = [];

  constructor(private readonly opts: { store?: Store; clock?: Clock; tuning?: Partial<AvailabilityTuning>; persistDebounceMs?: number } = {}) {
    this.clock = opts.clock ?? systemClock;
    this.tuning = { ...DEFAULT_AVAILABILITY_TUNING, ...opts.tuning };
  }

  private id(providerId: string, keyId: string): string {
    return `${providerId}|${keyId}`;
  }

  onTransition(fn: (providerId: string, keyId: string, t: AvailabilityTransition) => void): void {
    this.listeners.push(fn);
  }

  /** Current state; a known reset that has passed reads as available (recorded as a clock transition). */
  get(providerId: string, keyId: string): AvailabilityState {
    const now = this.clock();
    const k = this.id(providerId, keyId);
    const s = this.states.get(k);
    if (!s) return initial(now);
    if (SELF_EXPIRING.has(s.state) && s.until && s.until <= now) return this.apply(providerId, keyId, s, { ...initial(now), reason: 'reset time passed', source: 'clock' });
    return s;
  }

  routable(providerId: string, keyId: string): boolean {
    return isRoutable(this.get(providerId, keyId), this.clock());
  }

  observe(providerId: string, keyId: string, e: AvailabilityEvent): AvailabilityState {
    const cur = this.get(providerId, keyId);
    const next = transition(cur, e, this.clock(), this.tuning);
    return next === cur ? cur : this.apply(providerId, keyId, cur, next);
  }

  /** Records a background probe result and feeds it to the state machine. */
  probed(providerId: string, keyId: string, ok: boolean, reason = 'probe failed'): AvailabilityState {
    const s = this.observe(providerId, keyId, ok ? { kind: 'probe-ok', source: 'probe' } : { kind: 'probe-failed', source: 'probe', reason });
    const now = this.clock();
    const withProbe = { ...s, lastProbeAt: now, lastProbeOk: ok };
    this.states.set(this.id(providerId, keyId), withProbe);
    this.schedulePersist();
    return withProbe;
  }

  private apply(providerId: string, keyId: string, cur: AvailabilityState, next: AvailabilityState): AvailabilityState {
    const k = this.id(providerId, keyId);
    this.states.set(k, next);
    if (next.state !== cur.state || next.until !== cur.until) {
      const t: AvailabilityTransition = { at: next.since === cur.since ? this.clock() : next.since, from: cur.state, to: next.state, reason: next.reason, source: next.source, until: next.until };
      const h = this.history.get(k) ?? [];
      h.push(t);
      const cutoff = this.clock() - this.tuning.historyMs;
      while (h.length && (h[0].at < cutoff || h.length > this.tuning.historyMax)) h.shift();
      this.history.set(k, h);
      for (const fn of this.listeners) fn(providerId, keyId, t);
    }
    this.schedulePersist();
    return next;
  }

  /** Transitions of the last 24 h (oldest first). */
  transitions(providerId: string, keyId: string, sinceMs = this.tuning.historyMs): AvailabilityTransition[] {
    const cutoff = this.clock() - sinceMs;
    return (this.history.get(this.id(providerId, keyId)) ?? []).filter((t) => t.at >= cutoff);
  }

  list(): AvailabilityEntry[] {
    return [...this.states.keys()].map((k) => {
      const [providerId, ...rest] = k.split('|');
      const keyId = rest.join('|');
      return { providerId, keyId, ...this.get(providerId, keyId) };
    });
  }

  nextProbeAt(providerId: string, keyId: string): number | undefined {
    return nextProbeAt(this.get(providerId, keyId));
  }

  /** Forgets a key (removed). */
  forget(providerId: string, keyId: string): void {
    const k = this.id(providerId, keyId);
    this.states.delete(k);
    this.history.delete(k);
    this.schedulePersist();
  }

  // ───────────────────────────── persistence ─────────────────────────────

  private schedulePersist(): void {
    if (!this.opts.store || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => {});
    }, this.opts.persistDebounceMs ?? 2_000);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.opts.store) return;
    await this.opts.store.setKv(STORE_KEY, { states: [...this.states], history: [...this.history] });
  }

  async load(): Promise<void> {
    const d = await this.opts.store?.getKv<{ states?: Array<[string, AvailabilityState]>; history?: Array<[string, AvailabilityTransition[]]> }>(STORE_KEY);
    for (const [k, s] of d?.states ?? []) if (AVAILABILITY_STATES.includes(s?.state)) this.states.set(k, s);
    for (const [k, h] of d?.history ?? []) if (Array.isArray(h)) this.history.set(k, h);
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }
}
