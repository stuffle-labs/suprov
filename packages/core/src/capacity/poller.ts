import type { ProviderSpec } from '../catalogue/schema.js';
import type { ProviderKey } from '../types.js';
import type { Logger } from '../util/log.js';
import { silentLogger } from '../util/log.js';
import { systemClock, type Clock } from '../util/time.js';
import type { CapacityState } from './types.js';

export interface PollTarget {
  provider: ProviderSpec;
  key: ProviderKey;
}

export interface PollerOptions {
  targets: () => PollTarget[] | Promise<PollTarget[]>;
  /** Performs one background probe for a target. Must never be called on the request path. */
  probe: (t: PollTarget) => Promise<void>;
  headroom: (t: PollTarget) => CapacityState;
  /** An instant the target must be looked at by (e.g. just after a known reset or a backoff ends). */
  wakeAt?: (t: PollTarget) => number | undefined;
  /** Whether a target has anything worth polling (credits API, or micro-probe enabled). */
  pollable: (t: PollTarget) => boolean;
  concurrency?: number;
  clock?: Clock;
  random?: () => number;
  logger?: Logger;
  /** Scheduler tick; the poller wakes this often to dispatch due targets. */
  tickMs?: number;
}

const MIN = 60_000;

/**
 * Adaptive probe interval from current headroom:
 *   > 50% → 15 min, 25–50% → 8 min, 10–25% → 4 min, < 10% → 2 min, exhausted → just after reset.
 * If a known reset falls before the chosen interval, refresh shortly after it instead.
 * ±10% jitter avoids thundering herds.
 */
export function nextPollDelay(state: CapacityState, now: number, random: () => number = Math.random): number {
  const r = state.headroomRatio;
  let base: number;
  if (state.exhaustedUntil && state.exhaustedUntil > now) base = Math.max(30_000, state.exhaustedUntil - now + 5_000);
  else if (r > 0.5) base = 15 * MIN;
  else if (r > 0.25) base = 8 * MIN;
  else if (r > 0.1) base = 4 * MIN;
  else base = 2 * MIN;

  const resets = [state.windowResetsAt, state.dailyResetsAt].filter((x): x is number => typeof x === 'number' && x > now);
  for (const reset of resets) {
    const afterReset = reset - now + 5_000;
    if (afterReset < base && r < 0.5) base = Math.max(10_000, afterReset);
  }
  const jitter = 1 + (random() * 2 - 1) * 0.1;
  return Math.round(base * jitter);
}

export class CapacityPoller {
  private readonly due = new Map<string, number>();
  private readonly running = new Set<string>();
  private timer?: NodeJS.Timeout;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly concurrency: number;
  private readonly log: Logger;
  private stopped = true;

  constructor(private readonly opts: PollerOptions) {
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.concurrency = Math.max(1, opts.concurrency ?? 2);
    this.log = opts.logger ?? silentLogger;
  }

  private id(t: PollTarget): string {
    return `${t.provider.id}|${t.key.id}`;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = () => {
      if (this.stopped) return;
      void this.tick().finally(() => {
        if (this.stopped) return;
        this.timer = setTimeout(tick, this.opts.tickMs ?? 5_000);
        this.timer.unref?.();
      });
    };
    // First pass shortly after boot so startup is not delayed by network probes.
    this.timer = setTimeout(tick, 1_000 + Math.round(this.random() * 2_000));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** When the target is next scheduled (for introspection). */
  nextDue(t: PollTarget): number | undefined {
    return this.due.get(this.id(t));
  }

  /** Dispatches all due targets, honouring the concurrency cap. Returns how many were probed. */
  async tick(): Promise<number> {
    const now = this.clock();
    const targets = (await this.opts.targets()).filter((t) => this.opts.pollable(t));
    const ready: PollTarget[] = [];
    for (const t of targets) {
      const id = this.id(t);
      if (this.running.has(id)) continue;
      const due = this.due.get(id);
      if (due === undefined || due <= now) ready.push(t);
    }
    const slots = Math.max(0, this.concurrency - this.running.size);
    const batch = ready.slice(0, slots);
    await Promise.all(
      batch.map(async (t) => {
        const id = this.id(t);
        this.running.add(id);
        try {
          await this.opts.probe(t);
        } catch (err) {
          this.log.debug('capacity probe failed', { provider: t.provider.id, key: t.key.label, error: (err as Error).message });
        } finally {
          this.running.delete(id);
          const at = this.clock();
          const wake = this.opts.wakeAt?.(t);
          const due = at + nextPollDelay(this.opts.headroom(t), at, this.random);
          this.due.set(id, wake && wake > at ? Math.min(due, wake) : due);
        }
      }),
    );
    return batch.length;
  }
}
