import { dayKey, monthKey, nextMidnight, nextMonthStart } from '../util/time.js';

interface Event {
  t: number;
  tok: number;
  /** Monotonic sequence number. */
  n: number;
}

interface Bucket {
  r: number;
  t: number;
}

export interface LedgerSnapshot {
  events: Array<[number, number]>;
  seq?: number;
  days: Record<string, Bucket>;
}

export interface LedgerUsage {
  minute: Bucket;
  hour: Bucket;
  day: Bucket;
  month: Bucket;
  /** Oldest event in the last minute will leave the window at this instant. */
  minuteFreesAt?: number;
}

/**
 * Local usage ledger for one capacity scope. Keeps a 1-hour sliding event log (for per-minute and
 * per-hour limits) plus per-day buckets in the provider's reset timezone (for daily and monthly limits).
 */
export class Ledger {
  private events: Event[] = [];
  private days = new Map<string, Bucket>();
  private seq = 0;

  constructor(
    readonly timezone = 'UTC',
    readonly monthlyWindow: 'calendar' | 'rolling-30d' = 'calendar',
  ) {}

  /** Records a request attempt (counts against request limits even if it later fails). */
  recordRequest(now: number, tokens = 0): void {
    this.events.push({ t: now, tok: tokens, n: ++this.seq });
    const b = this.bucket(now);
    b.r += 1;
    b.t += tokens;
    this.prune(now);
  }

  /** Adds tokens to the most recent request (usage known only after completion). */
  addTokens(now: number, tokens: number): void {
    if (tokens <= 0) return;
    const last = this.events[this.events.length - 1];
    if (last) last.tok += tokens;
    else this.events.push({ t: now, tok: tokens, n: ++this.seq });
    this.bucket(now).t += tokens;
  }

  usage(now: number): LedgerUsage {
    this.prune(now);
    const minute: Bucket = { r: 0, t: 0 };
    const hour: Bucket = { r: 0, t: 0 };
    let minuteFreesAt: number | undefined;
    for (const e of this.events) {
      if (e.t > now - 3_600_000) {
        hour.r++;
        hour.t += e.tok;
      }
      if (e.t > now - 60_000) {
        minute.r++;
        minute.t += e.tok;
        if (minuteFreesAt === undefined) minuteFreesAt = e.t + 60_000;
      }
    }
    const today = this.days.get(dayKey(now, this.timezone)) ?? { r: 0, t: 0 };
    const month: Bucket = { r: 0, t: 0 };
    if (this.monthlyWindow === 'rolling-30d') {
      const cutoff = dayKey(now - 30 * 86_400_000, this.timezone);
      for (const [k, b] of this.days) if (k > cutoff) (month.r += b.r), (month.t += b.t);
    } else {
      const mk = monthKey(now, this.timezone);
      for (const [k, b] of this.days) if (k.startsWith(mk)) (month.r += b.r), (month.t += b.t);
    }
    return { minute, hour, day: { ...today }, month, minuteFreesAt };
  }

  /** Current sequence number; pass to `sinceSeq` later to count newer events. */
  get sequence(): number {
    return this.seq;
  }

  /** Requests/tokens recorded after sequence `n` (within the last hour). */
  sinceSeq(n: number): { r: number; tok: number } {
    let r = 0;
    let tok = 0;
    for (let i = this.events.length - 1; i >= 0 && this.events[i].n > n; i--) {
      r++;
      tok += this.events[i].tok;
    }
    return { r, tok };
  }

  nextDailyReset(now: number): number {
    return nextMidnight(now, this.timezone);
  }

  nextMonthlyReset(now: number): number {
    if (this.monthlyWindow === 'rolling-30d') {
      const oldest = [...this.days.keys()].sort()[0];
      return oldest ? Date.parse(oldest + 'T00:00:00Z') + 31 * 86_400_000 : now + 30 * 86_400_000;
    }
    return nextMonthStart(now, this.timezone);
  }

  private bucket(now: number): Bucket {
    const k = dayKey(now, this.timezone);
    let b = this.days.get(k);
    if (!b) this.days.set(k, (b = { r: 0, t: 0 }));
    return b;
  }

  private prune(now: number): void {
    const cutoff = now - 3_600_000;
    let i = 0;
    while (i < this.events.length && this.events[i].t <= cutoff) i++;
    if (i) this.events.splice(0, i);
    if (this.days.size > 40) {
      const keep = dayKey(now - 35 * 86_400_000, this.timezone);
      for (const k of this.days.keys()) if (k < keep) this.days.delete(k);
    }
  }

  snapshot(): LedgerSnapshot {
    return {
      events: this.events.map((e) => [e.t, e.tok]),
      seq: this.seq,
      days: Object.fromEntries(this.days),
    };
  }

  restore(s: LedgerSnapshot | undefined): void {
    if (!s) return;
    const evs = s.events ?? [];
    this.seq = Math.max(s.seq ?? 0, evs.length);
    const first = this.seq - evs.length;
    this.events = evs.map(([t, tok], i) => ({ t, tok, n: first + i + 1 }));
    this.days = new Map(Object.entries(s.days ?? {}));
  }
}
