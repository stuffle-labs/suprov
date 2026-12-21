import type { CapacityState, Confidence, Limits } from './types';

export type Level = 'ok' | 'warn' | 'bad' | 'exhausted';

/** Clamps to 0..1; NaN and non-finite values count as empty. */
export function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/** Fraction remaining of a limit; undefined when either side is unknown. */
export function ratio(remaining: number | undefined, limit: number | undefined): number | undefined {
  if (remaining === undefined || limit === undefined) return undefined;
  if (limit <= 0) return remaining > 0 ? 1 : 0;
  return clamp01(remaining / limit);
}

/** Visual level: ≥ 50% ok, ≥ 10% warn, > 0 bad, otherwise exhausted. Mirrors the poller's thresholds. */
export function level(r: number, exhausted = false): Level {
  if (exhausted || r <= 0) return 'exhausted';
  if (r < 0.1) return 'bad';
  if (r < 0.5) return 'warn';
  return 'ok';
}

/** SVG arc geometry for a ring gauge: dash array/offset that fills `r` of the circumference. */
export function arc(r: number, radius: number): { circumference: number; dash: number; offset: number } {
  const circumference = 2 * Math.PI * radius;
  const dash = clamp01(r) * circumference;
  return { circumference, dash, offset: circumference - dash };
}

export interface Meter {
  key: 'requests' | 'tokens' | 'credits';
  label: string;
  remaining?: number;
  limit?: number;
  ratio?: number;
}

/** The limit a remaining-requests figure is most likely measured against (tightest published window). */
function requestLimit(l: Limits, binding?: string): number | undefined {
  if (binding?.includes('rpm') || binding?.endsWith('/minute')) return l.rpm;
  return l.rpd ?? l.monthlyRequests ?? l.rph ?? l.rpm;
}

function tokenLimit(l: Limits, binding?: string): number | undefined {
  if (binding?.includes('tpm')) return l.tpm;
  return l.tpd ?? l.monthlyTokens ?? l.weeklyTokens ?? l.tpm ?? l.trialTokens;
}

/** Requests / tokens / credits meters for one key. When the gateway gives only remaining counts, the
 * published seed limits are used as the denominator; if the count exceeds the seed we show it as full. */
export function meters(c: CapacityState, limits: Limits): Meter[] {
  const out: Meter[] = [];
  const credLimit = limits.monthlyCreditsUsd ?? limits.trialCreditsUsd;
  const add = (key: Meter['key'], label: string, remaining: number | undefined, limit: number | undefined) => {
    if (remaining === undefined) return;
    const lim = limit !== undefined ? Math.max(limit, remaining) : undefined;
    out.push({ key, label, remaining, limit: lim, ratio: ratio(remaining, lim) });
  };
  add('requests', 'Requests', c.remainingRequests, requestLimit(limits, c.bindingConstraint));
  add('tokens', 'Tokens', c.remainingTokens, tokenLimit(limits, c.bindingConstraint));
  add('credits', 'Credits', c.remainingCredits, credLimit);
  return out;
}

/** Headroom for a provider: the best key (any key with room makes the provider usable). */
export function providerHeadroom(caps: CapacityState[]): CapacityState | undefined {
  return caps.reduce<CapacityState | undefined>((best, c) => (!best || c.headroomRatio > best.headroomRatio ? c : best), undefined);
}

/** Soonest meaningful reset: exhaustion end, else short window, else daily. */
export function nextReset(c: CapacityState, now = Date.now()): number | undefined {
  const cands = [c.exhaustedUntil, c.windowResetsAt, c.dailyResetsAt].filter((t): t is number => !!t && t > now);
  if (c.exhaustedUntil && c.exhaustedUntil > now) return c.exhaustedUntil;
  return cands.sort((a, b) => a - b)[0];
}

export const CONFIDENCE_HELP: Record<Confidence, string> = {
  reported: 'The provider reported this figure (headers or a usage API) recently.',
  inferred: 'Estimated from published free-tier limits and the local request ledger.',
  stale: 'Last reported figure is old; it will refresh on the next call or probe.',
};
