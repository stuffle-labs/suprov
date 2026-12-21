import { mayServeFree } from '../catalogue/free.js';
import type { ProviderSpec } from '../catalogue/schema.js';
import type { ProviderKey } from '../types.js';
import type { AvailabilityStateName, AvailabilityTracker, AvailabilityTransition } from './availability.js';
import { isRoutable } from './availability.js';
import type { CapacityEngine } from './engine.js';
import type { FreeUseBudget, FreeUseStatus } from './free-use.js';

/** One provider key's availability, credits and windows, as the admin API and Mission Control show it. */
export interface AvailabilityRow {
  providerId: string;
  displayName: string;
  keyId: string;
  keyLabel: string;
  /** `free`: serves free traffic (recurring free tier, local, or operator free-use models); `paid`: credit/paid only. */
  pool: 'free' | 'paid';
  state: AvailabilityStateName;
  routable: boolean;
  since: number;
  until?: number;
  reason: string;
  source: string;
  credits?: { remaining?: number; limit?: number; used?: number; currency?: string; resetAt?: number; observedAt: number };
  requests?: { remaining?: number; resetAt?: number };
  tokens?: { remaining?: number };
  dailyResetAt?: number;
  confidence: string;
  headroomRatio: number;
  lastProbeAt?: number;
  lastProbeOk?: boolean;
  nextProbeAt?: number;
  freeUse?: FreeUseStatus;
  transitions: AvailabilityTransition[];
}

export interface FreeCapacitySummary {
  /** Configured free-pool providers with at least one routable key. */
  available: number;
  total: number;
  /** Sum of known remaining requests today across routable free keys (lower bound; unknown windows not counted). */
  estRequestsLeft: number;
  /** Free keys whose remaining requests are not reported (their capacity is not in the estimate). */
  unknownKeys: number;
  /** Every free provider is out: the soonest time one is expected back, if known. */
  allExhausted: boolean;
  nextBackAt?: number;
}

export interface AvailabilityReport {
  asOf: number;
  summary: { free: FreeCapacitySummary; paid: { available: number; total: number } };
  items: AvailabilityRow[];
}

export interface AvailabilityReportDeps {
  providers: () => Map<string, ProviderSpec>;
  keys: () => ProviderKey[];
  enabled: (p: ProviderSpec) => boolean;
  capacity: CapacityEngine;
  availability: AvailabilityTracker;
  freeUse?: FreeUseBudget;
  nextPoll?: (p: ProviderSpec, key: ProviderKey) => number | undefined;
  clock: () => number;
}

const inPool = (p: ProviderSpec, freeUse?: FreeUseBudget): 'free' | 'paid' => (mayServeFree(p) || freeUse?.rule(p) ? 'free' : 'paid');

/** Builds the per provider × key availability report plus the fleet summary. Read-only. */
export function availabilityReport(d: AvailabilityReportDeps): AvailabilityReport {
  const now = d.clock();
  const items: AvailabilityRow[] = [];
  for (const key of d.keys()) {
    const p = d.providers().get(key.providerId);
    if (!p || !d.enabled(p) || key.implicit) continue;
    const st = d.availability.get(p.id, key.id);
    const cap = d.capacity.keyHeadroom(p, key);
    const cr = d.capacity.credits(p.id, key.id);
    const fu = d.freeUse?.status(p, key);
    const dueProbe = d.availability.nextProbeAt(p.id, key.id);
    const polled = d.nextPoll?.(p, key);
    items.push({
      providerId: p.id,
      displayName: p.displayName,
      keyId: key.id,
      keyLabel: key.label,
      pool: inPool(p, d.freeUse),
      state: st.state,
      routable: isRoutable(st, now) && (!fu || !fu.exhausted || mayServeFree(p)),
      since: st.since,
      until: st.until,
      reason: st.reason,
      source: st.source,
      credits: cr && (cr.remainingCredits !== undefined || cr.limitCredits !== undefined) ? { remaining: cr.remainingCredits, limit: cr.limitCredits, used: cr.usageCredits, currency: cr.currency, resetAt: cr.resetAt ?? (cr.depletedUntil && cr.depletedUntil < Number.MAX_SAFE_INTEGER ? cr.depletedUntil : undefined), observedAt: cr.at } : undefined,
      requests: cap.remainingRequests !== undefined || cap.windowResetsAt ? { remaining: cap.remainingRequests, resetAt: cap.exhaustedUntil ?? cap.windowResetsAt } : undefined,
      tokens: cap.remainingTokens !== undefined ? { remaining: cap.remainingTokens } : undefined,
      dailyResetAt: cap.dailyResetsAt,
      confidence: cap.confidence,
      headroomRatio: cap.headroomRatio,
      lastProbeAt: st.lastProbeAt,
      lastProbeOk: st.lastProbeOk,
      nextProbeAt: [dueProbe, polled].filter((x): x is number => !!x).sort((a, b) => a - b)[0],
      freeUse: fu,
      transitions: d.availability.transitions(p.id, key.id),
    });
  }
  return { asOf: now, summary: summarise(items), items };
}

function summarise(items: AvailabilityRow[]): AvailabilityReport['summary'] {
  const byPool = (pool: 'free' | 'paid') => {
    const rows = items.filter((r) => r.pool === pool);
    const providers = new Set(rows.map((r) => r.providerId));
    const up = new Set(rows.filter((r) => r.routable && r.headroomRatio > 0).map((r) => r.providerId));
    return { rows, providers, up };
  };
  const free = byPool('free');
  const paid = byPool('paid');
  const live = free.rows.filter((r) => r.routable && r.headroomRatio > 0);
  const requestsLeft = (r: AvailabilityRow) => Math.min(r.requests?.remaining ?? Infinity, r.freeUse ? Math.max(0, r.freeUse.requestLimit - r.freeUse.requests) : Infinity);
  const known = live.map(requestsLeft).filter((n) => Number.isFinite(n));
  const backs = free.rows.map((r) => r.until).filter((t): t is number => !!t);
  const allExhausted = free.providers.size > 0 && free.up.size === 0;
  return {
    free: {
      available: free.up.size,
      total: free.providers.size,
      estRequestsLeft: known.reduce((a, b) => a + b, 0),
      unknownKeys: live.length - known.length,
      allExhausted,
      nextBackAt: allExhausted && backs.length ? Math.min(...backs) : undefined,
    },
    paid: { available: paid.up.size, total: paid.providers.size },
  };
}
