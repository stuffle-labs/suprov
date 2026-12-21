import { describe, expect, it } from 'vitest';
import { CapacityEngine, Ledger, getProbeParser, nextMidnight, nextPollDelay, CapacityPoller, type CapacityState, type ProviderKey } from '../src/index.js';
import { spec } from './helpers.js';

const key: ProviderKey = { id: 'k1', providerId: 'p', label: 'main', fields: {} };

function engine(providers: ReturnType<typeof spec>[], clock: { now: number }) {
  const map = new Map(providers.map((p) => [p.id, p]));
  return new CapacityEngine(() => map, { clock: () => clock.now });
}

describe('ledger reset semantics', () => {
  it('daily counters reset at UTC midnight', () => {
    const l = new Ledger('UTC');
    const t = Date.UTC(2026, 2, 10, 23, 59, 0);
    l.recordRequest(t, 100);
    l.recordRequest(t + 30_000, 50);
    expect(l.usage(t + 40_000).day).toEqual({ r: 2, t: 150 });
    const after = Date.UTC(2026, 2, 11, 0, 0, 1);
    expect(l.usage(after).day).toEqual({ r: 0, t: 0 });
    expect(l.nextDailyReset(t)).toBe(Date.UTC(2026, 2, 11));
  });

  it('Pacific-midnight providers reset at 08:00 UTC in winter and 07:00 UTC in summer', () => {
    expect(nextMidnight(Date.UTC(2026, 0, 15, 12), 'America/Los_Angeles')).toBe(Date.UTC(2026, 0, 16, 8));
    expect(nextMidnight(Date.UTC(2026, 6, 15, 12), 'America/Los_Angeles')).toBe(Date.UTC(2026, 6, 16, 7));
    const l = new Ledger('America/Los_Angeles');
    const before = Date.UTC(2026, 0, 16, 7, 30); // 23:30 PST
    l.recordRequest(before, 10);
    expect(l.usage(Date.UTC(2026, 0, 16, 7, 59)).day.r).toBe(1); // still the same Pacific day although UTC day changed
    expect(l.usage(Date.UTC(2026, 0, 16, 8, 1)).day.r).toBe(0);
  });

  it('per-minute window slides and reports when the oldest request frees up', () => {
    const l = new Ledger();
    const t = Date.UTC(2026, 0, 1, 10);
    l.recordRequest(t, 10);
    l.recordRequest(t + 20_000, 10);
    const u = l.usage(t + 30_000);
    expect(u.minute.r).toBe(2);
    expect(u.minuteFreesAt).toBe(t + 60_000);
    expect(l.usage(t + 61_000).minute.r).toBe(1);
  });

  it('calendar month and rolling 30-day windows', () => {
    const cal = new Ledger('UTC', 'calendar');
    const roll = new Ledger('UTC', 'rolling-30d');
    const jan31 = Date.UTC(2026, 0, 31, 12);
    cal.recordRequest(jan31, 1000);
    roll.recordRequest(jan31, 1000);
    const feb2 = Date.UTC(2026, 1, 2, 12);
    expect(cal.usage(feb2).month.t).toBe(0);
    expect(roll.usage(feb2).month.t).toBe(1000);
    expect(roll.usage(Date.UTC(2026, 2, 5)).month.t).toBe(0);
  });

  it('snapshot/restore round-trips', () => {
    const l = new Ledger();
    const t = Date.UTC(2026, 0, 1, 10);
    l.recordRequest(t, 42);
    const l2 = new Ledger();
    l2.restore(JSON.parse(JSON.stringify(l.snapshot())));
    expect(l2.usage(t + 1000).day).toEqual({ r: 1, t: 42 });
  });
});

describe('capacity engine', () => {
  it('seeds headroom from catalogue limits and counts usage', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: { rpm: 2, rpd: 10 } });
    const e = engine([p], clock);
    expect(e.check(p, key, 'm', 100).ok).toBe(true);
    e.recordAttempt(p, key, 'm');
    e.recordAttempt(p, key, 'm');
    const c = e.check(p, key, 'm', 100);
    expect(c.ok).toBe(false);
    expect(c.reason).toMatch(/rpm/);
    expect(c.state.confidence).toBe('inferred');
    clock.now += 61_000;
    expect(e.check(p, key, 'm', 100).ok).toBe(true);
  });

  it('token limits apply estimate × safety margin', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: { tpm: 1000 } });
    const e = engine([p], clock);
    expect(e.check(p, key, 'm', 800, 1.2).ok).toBe(true);
    expect(e.check(p, key, 'm', 900, 1.2).ok).toBe(false);
  });

  it('learns from a 429: exhausted until retry-after and lowers its estimate', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: { rpm: 30 } });
    const e = engine([p], clock);
    for (let i = 0; i < 5; i++) e.recordAttempt(p, key, 'm');
    const st = e.recordRateLimited(p, key, 'm', { 'retry-after': '20' });
    expect(st.exhaustedUntil).toBe(clock.now + 20_000);
    expect(e.check(p, key, 'm', 10).ok).toBe(false);
    clock.now += 21_000;
    // Retry-after elapsed, but the learned rpm (5) is still binding inside the same minute.
    expect(e.check(p, key, 'm', 10).ok).toBe(false);
    clock.now += 40_000;
    expect(e.check(p, key, 'm', 10).ok).toBe(true);
    for (let i = 0; i < 5; i++) e.recordAttempt(p, key, 'm');
    expect(e.check(p, key, 'm', 10).reason).toMatch(/rpm/);
  });

  it('429 near the daily cap marks exhausted until the next daily reset', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 15) };
    const p = spec({ id: 'p', limits: { rpd: 10 }, resetTimezone: 'America/Los_Angeles' });
    const e = engine([p], clock);
    for (let i = 0; i < 10; i++) {
      e.recordAttempt(p, key, 'm');
      clock.now += 61_000;
    }
    const st = e.recordRateLimited(p, key, 'm', undefined);
    expect(st.exhaustedUntil).toBe(Date.UTC(2026, 0, 2, 8));
  });

  it('a 429 without any hint learns a lower daily cap after repeated failures', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: {} });
    const e = engine([p], clock);
    e.recordAttempt(p, key, 'm');
    const st = e.recordRateLimited(p, key, 'm', undefined);
    expect(st.exhaustedUntil).toBeGreaterThan(clock.now);
    expect(st.exhaustedUntil! - clock.now).toBeLessThanOrEqual(60_000);
  });

  it('provider-reported headers override ledger estimates and are marked reported', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: { rpd: 1000 } });
    const e = engine([p], clock);
    e.recordAttempt(p, key, 'm');
    e.recordSuccess(p, key, 'm', { 'x-ratelimit-limit-requests-day': '1000', 'x-ratelimit-remaining-requests-day': '1', 'x-ratelimit-reset-requests-day': '3600' }, 10);
    const st = e.state(p, key, 'm');
    expect(st.confidence).toBe('reported');
    expect(st.remainingRequests).toBe(1);
    e.recordAttempt(p, key, 'm');
    expect(e.check(p, key, 'm', 1).ok).toBe(false); // the one remaining request was used locally since the report
    clock.now += 3_601_000;
    expect(e.check(p, key, 'm', 1).ok).toBe(true); // reported window rolled over
  });

  it('per-model limit scope keeps models independent', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limitScope: 'model', limits: { rpm: 1 }, models: [{ id: 'a' }, { id: 'b' }] });
    const e = engine([p], clock);
    e.recordAttempt(p, key, 'a');
    expect(e.check(p, key, 'a', 1).ok).toBe(false);
    expect(e.check(p, key, 'b', 1).ok).toBe(true);
  });

  it('credits probes (OpenRouter /key) feed remaining credits and RPD override', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', limits: { rpd: 1000 } });
    const e = engine([p], clock);
    // A paid account whose credit limit is spent has no headroom…
    e.applyCredits(p, key, getProbeParser('openrouter-key')!({ data: { limit: 10, limit_remaining: 0, usage: 10, is_free_tier: false } }, clock.now));
    expect(e.state(p, key, 'm').remainingCredits).toBe(0);
    expect(e.check(p, key, 'm', 1).ok).toBe(false);
    // …but a free-tier account's $0 balance is normal: :free models spend the daily request allowance instead.
    e.applyCredits(p, key, getProbeParser('openrouter-key')!({ data: { limit: 10, limit_remaining: 0, usage: 0, is_free_tier: true } }, clock.now));
    expect(e.check(p, key, 'm', 1).ok).toBe(true);
    e.applyCredits(p, key, getProbeParser('openrouter-key')!({ data: { limit: null, limit_remaining: null, is_free_tier: true } }, clock.now));
    expect(e.state(p, key, 'm').remainingRequests).toBe(50); // free accounts: 50 rpd on :free models
  });

  it('402 depletes a trial key permanently until a probe says otherwise', () => {
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const p = spec({ id: 'p', freeTier: 'trial' });
    const e = engine([p], clock);
    e.recordCreditsDepleted(p, key);
    clock.now += 7 * 86_400_000;
    expect(e.check(p, key, 'm', 1).ok).toBe(false);
  });
});

describe('adaptive poller', () => {
  const now = Date.UTC(2026, 0, 1, 10);
  const st = (over: Partial<CapacityState>): CapacityState => ({ providerId: 'p', keyId: 'k', keyLabel: 'k', model: '*', confidence: 'reported', headroomRatio: 1, ...over });
  const noJitter = () => 0.5;

  it('interval follows headroom bands', () => {
    expect(nextPollDelay(st({ headroomRatio: 0.9 }), now, noJitter)).toBe(15 * 60_000);
    expect(nextPollDelay(st({ headroomRatio: 0.4 }), now, noJitter)).toBe(8 * 60_000);
    expect(nextPollDelay(st({ headroomRatio: 0.2 }), now, noJitter)).toBe(4 * 60_000);
    expect(nextPollDelay(st({ headroomRatio: 0.05 }), now, noJitter)).toBe(2 * 60_000);
  });

  it('refreshes just after a known reset when headroom is low', () => {
    expect(nextPollDelay(st({ headroomRatio: 0.05, windowResetsAt: now + 30_000 }), now, noJitter)).toBe(35_000);
    expect(nextPollDelay(st({ headroomRatio: 0, exhaustedUntil: now + 600_000 }), now, noJitter)).toBe(605_000);
    // plenty of headroom: an upcoming reset does not trigger extra polling
    expect(nextPollDelay(st({ headroomRatio: 0.9, windowResetsAt: now + 30_000 }), now, noJitter)).toBe(15 * 60_000);
  });

  it('applies ±10% jitter', () => {
    expect(nextPollDelay(st({ headroomRatio: 0.9 }), now, () => 0)).toBe(Math.round(15 * 60_000 * 0.9));
    expect(nextPollDelay(st({ headroomRatio: 0.9 }), now, () => 1)).toBe(Math.round(15 * 60_000 * 1.1));
  });

  it('honours the concurrency cap and schedules targets by headroom', async () => {
    const clock = { now };
    const p = spec({ id: 'p' });
    const targets = ['a', 'b', 'c'].map((id) => ({ provider: p, key: { id, providerId: 'p', label: id, fields: {} } }));
    let inflight = 0;
    let maxInflight = 0;
    const probed: string[] = [];
    const poller = new CapacityPoller({
      targets: () => targets,
      pollable: () => true,
      probe: async (t) => {
        inflight++;
        maxInflight = Math.max(maxInflight, inflight);
        probed.push(t.key.id);
        await new Promise((r) => setTimeout(r, 5));
        inflight--;
      },
      headroom: (t) => st({ headroomRatio: t.key.id === 'a' ? 0.05 : 0.9 }),
      concurrency: 2,
      clock: () => clock.now,
      random: noJitter,
    });
    expect(await poller.tick()).toBe(2);
    expect(maxInflight).toBe(2);
    expect(await poller.tick()).toBe(1);
    expect(probed.sort()).toEqual(['a', 'b', 'c']);
    expect(await poller.tick()).toBe(0); // nothing due yet
    expect(poller.nextDue(targets[0])).toBe(now + 2 * 60_000);
    expect(poller.nextDue(targets[1])).toBe(now + 15 * 60_000);
    clock.now += 2 * 60_000;
    expect(await poller.tick()).toBe(1); // only the low-headroom key is due
  });
});
