import type { FreeUseRule } from '../config.js';
import type { ModelSpec, ProviderSpec } from '../catalogue/schema.js';
import { hintMatches } from '../models/describe.js';
import type { ProviderKey } from '../types.js';
import { dayKey, nextMidnight, systemClock, type Clock } from '../util/time.js';

interface Day {
  day: string;
  requests: number;
  /** Credits the key reported first on this day (the base of the share). */
  startCredits?: number;
}

export interface FreeUseStatus {
  providerId: string;
  keyId: string;
  day: string;
  requests: number;
  requestLimit: number;
  startCredits?: number;
  creditsSpent?: number;
  creditBudget?: number;
  exhausted: boolean;
  resetsAt: number;
}

/**
 * Daily budget for operator-flagged cheap models of credit-funded providers (`routing.freeUse`): free traffic may use
 * them until it has made `dailyRequests` requests or spent `maxDailyShare` of the credits the key reported at the
 * first probe of the UTC day (spend = start balance − latest balance, so no currency conversion is needed).
 */
export class FreeUseBudget {
  private readonly days = new Map<string, Day>();
  private readonly clock: Clock;

  constructor(
    private readonly rules: () => Record<string, FreeUseRule>,
    /** Latest reported credit balance of a key, if its provider publishes one. */
    private readonly credits: (p: ProviderSpec, key: ProviderKey) => number | undefined,
    clock?: Clock,
  ) {
    this.clock = clock ?? systemClock;
  }

  rule(p: ProviderSpec): FreeUseRule | undefined {
    return this.rules()[p.id];
  }

  /** Whether the operator flagged this model for free use (budget not considered). */
  flagged(p: ProviderSpec, m: ModelSpec): boolean {
    return !!this.rule(p)?.models.some((g) => hintMatches(g, m.id));
  }

  private day(p: ProviderSpec, key: ProviderKey): Day {
    const id = `${p.id}|${key.id}`;
    const today = dayKey(this.clock());
    let d = this.days.get(id);
    if (!d || d.day !== today) this.days.set(id, (d = { day: today, requests: 0 }));
    if (d.startCredits === undefined) d.startCredits = this.credits(p, key);
    return d;
  }

  status(p: ProviderSpec, key: ProviderKey): FreeUseStatus | undefined {
    const r = this.rule(p);
    if (!r) return undefined;
    const d = this.day(p, key);
    const now = this.credits(p, key);
    const creditBudget = d.startCredits !== undefined ? d.startCredits * r.maxDailyShare : undefined;
    const creditsSpent = d.startCredits !== undefined && now !== undefined ? Math.max(0, d.startCredits - now) : undefined;
    const exhausted = d.requests >= r.dailyRequests || (creditBudget !== undefined && creditsSpent !== undefined && creditsSpent >= creditBudget);
    return { providerId: p.id, keyId: key.id, day: d.day, requests: d.requests, requestLimit: r.dailyRequests, startCredits: d.startCredits, creditsSpent, creditBudget, exhausted, resetsAt: nextMidnight(this.clock()) };
  }

  /** A flagged model whose key still has free-use budget today. */
  allows(p: ProviderSpec, key: ProviderKey, m: ModelSpec): boolean {
    return this.flagged(p, m) && !this.status(p, key)!.exhausted;
  }

  record(p: ProviderSpec, key: ProviderKey): void {
    if (this.rule(p)) this.day(p, key).requests++;
  }
}
