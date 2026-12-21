import { describe, expect, it } from 'vitest';
import { arc, clamp01, level, meters, nextReset, providerHeadroom, ratio } from './headroom';
import type { CapacityState } from './types';

const cap = (o: Partial<CapacityState>): CapacityState => ({ providerId: 'p', keyId: 'k', keyLabel: 'k', model: '*', confidence: 'inferred', headroomRatio: 1, ...o });

describe('headroom gauge math', () => {
  it('clamps ratios and handles unknown or zero limits', () => {
    expect(clamp01(1.4)).toBe(1);
    expect(clamp01(-2)).toBe(0);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(ratio(250, 1000)).toBe(0.25);
    expect(ratio(undefined, 1000)).toBeUndefined();
    expect(ratio(5, 0)).toBe(1);
    expect(ratio(0, 0)).toBe(0);
  });

  it('maps ratios to levels using the poller thresholds', () => {
    expect(level(0.8)).toBe('ok');
    expect(level(0.5)).toBe('ok');
    expect(level(0.3)).toBe('warn');
    expect(level(0.05)).toBe('bad');
    expect(level(0)).toBe('exhausted');
    expect(level(0.9, true)).toBe('exhausted');
  });

  it('computes ring arc dash offsets', () => {
    const a = arc(0.25, 10);
    expect(a.circumference).toBeCloseTo(2 * Math.PI * 10);
    expect(a.dash).toBeCloseTo(a.circumference / 4);
    expect(a.offset).toBeCloseTo((a.circumference * 3) / 4);
    expect(arc(2, 10).offset).toBeCloseTo(0);
  });

  it('builds meters against seed limits, never exceeding full', () => {
    const ms = meters(cap({ remainingRequests: 900, remainingTokens: 300_000, remainingCredits: 2.5 }), { rpd: 1000, tpd: 200_000, monthlyCreditsUsd: 5 });
    expect(ms.map((m) => m.key)).toEqual(['requests', 'tokens', 'credits']);
    expect(ms[0].ratio).toBe(0.9);
    expect(ms[1]).toMatchObject({ limit: 300_000, ratio: 1 }); // reported above seed → full
    expect(ms[2].ratio).toBe(0.5);
    expect(meters(cap({ remainingRequests: 12, bindingConstraint: 'rpm' }), { rpm: 30, rpd: 1000 })[0].ratio).toBeCloseTo(0.4);
    expect(meters(cap({}), { rpd: 10 })).toEqual([]);
  });

  it('picks the best key and the soonest reset', () => {
    expect(providerHeadroom([cap({ keyId: 'a', headroomRatio: 0.2 }), cap({ keyId: 'b', headroomRatio: 0.7 })])?.keyId).toBe('b');
    expect(providerHeadroom([])).toBeUndefined();
    const now = 1_000_000;
    expect(nextReset(cap({ windowResetsAt: now + 60_000, dailyResetsAt: now + 3_600_000 }), now)).toBe(now + 60_000);
    expect(nextReset(cap({ exhaustedUntil: now + 7_200_000, windowResetsAt: now + 60_000 }), now)).toBe(now + 7_200_000);
    expect(nextReset(cap({ windowResetsAt: now - 1 }), now)).toBeUndefined();
  });
});
