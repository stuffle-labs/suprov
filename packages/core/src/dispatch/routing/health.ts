import { systemClock, type Clock } from '../../util/time.js';
import type { UpstreamError } from '../protocol/types.js';

/** A (provider, key, model) taken out of routing after a failure that retrying will not fix soon. */
export interface Unavailable {
  providerId: string;
  keyId: string;
  model: string;
  until: number;
  reason: string;
}

/** Which failures take a target out of routing, and for how long. Data, not branches; the first match wins. */
export interface CooldownRule {
  readonly name: string;
  when(e: UpstreamError): boolean;
  /** Cooldown in ms (0 disables the rule). */
  ms(policy: { notFoundCooldownSec: number }): number;
  reason(e: UpstreamError): string;
}

export const COOLDOWN_RULES: CooldownRule[] = [
  {
    name: 'model-not-found',
    when: (e) => e.kind === 'not_supported' && e.status === 404,
    ms: (policy) => policy.notFoundCooldownSec * 1000,
    reason: (e) => `model/deployment not found upstream (404): ${e.message.slice(0, 160)}`,
  },
];

interface Stats {
  latencies: number[];
  errorEwma: number;
  samples: number;
  lastError?: { at: number; message: string };
  lastOk?: number;
}

const MAX_SAMPLES = 50;
const ALPHA = 0.2;

const targetKey = (providerId: string, keyId: string, model: string) => `${providerId}|${keyId}|${model}`;

/**
 * Rolling latency p50 and EWMA error rate per provider/model, plus per-(provider, key, model) cooldowns for
 * failures that will repeat on every request (e.g. a 404 for an undeployed model). In-memory only.
 */
export class HealthTracker {
  private readonly stats = new Map<string, Stats>();
  private readonly cooldowns = new Map<string, Unavailable>();
  constructor(
    private readonly clock: Clock = systemClock,
    private readonly rules: CooldownRule[] = COOLDOWN_RULES,
  ) {}

  /** Applies the first matching cooldown rule to the failed target; returns the cooldown when one was set. */
  learn(providerId: string, keyId: string, model: string, e: UpstreamError, policy: { notFoundCooldownSec: number }): Unavailable | undefined {
    const rule = this.rules.find((r) => r.when(e));
    const ms = rule?.ms(policy) ?? 0;
    if (!rule || ms <= 0) return undefined;
    const u: Unavailable = { providerId, keyId, model, until: this.clock() + ms, reason: rule.reason(e) };
    this.cooldowns.set(targetKey(providerId, keyId, model), u);
    return u;
  }

  /** The active cooldown of a target, if any (expired ones are dropped). */
  unavailable(providerId: string, keyId: string, model: string): Unavailable | undefined {
    const k = targetKey(providerId, keyId, model);
    const u = this.cooldowns.get(k);
    if (u && u.until <= this.clock()) this.cooldowns.delete(k);
    return u && u.until > this.clock() ? u : undefined;
  }

  /** Clears cooldowns of a key (rediscovery) or one target (success). */
  clear(providerId: string, keyId: string, model?: string): void {
    for (const [k, u] of this.cooldowns) if (u.providerId === providerId && u.keyId === keyId && (model === undefined || u.model === model)) this.cooldowns.delete(k);
  }

  /** Active cooldowns of a provider, for the admin view and doctor. */
  unavailableFor(providerId: string): Unavailable[] {
    const now = this.clock();
    return [...this.cooldowns.values()].filter((u) => u.providerId === providerId && u.until > now);
  }

  private get(id: string): Stats {
    let s = this.stats.get(id);
    if (!s) this.stats.set(id, (s = { latencies: [], errorEwma: 0, samples: 0 }));
    return s;
  }

  recordSuccess(providerId: string, model: string, latencyMs: number, keyId?: string): void {
    if (keyId !== undefined) this.clear(providerId, keyId, model);
    for (const id of [providerId, `${providerId}/${model}`]) {
      const s = this.get(id);
      s.latencies.push(latencyMs);
      if (s.latencies.length > MAX_SAMPLES) s.latencies.shift();
      s.errorEwma = s.errorEwma * (1 - ALPHA);
      s.samples++;
      s.lastOk = this.clock();
    }
  }

  recordFailure(providerId: string, model: string, message: string): void {
    for (const id of [providerId, `${providerId}/${model}`]) {
      const s = this.get(id);
      s.errorEwma = s.errorEwma * (1 - ALPHA) + ALPHA;
      s.samples++;
      s.lastError = { at: this.clock(), message };
    }
  }

  p50(providerId: string, model?: string): number | undefined {
    const s = this.stats.get(model ? `${providerId}/${model}` : providerId) ?? (model ? this.stats.get(providerId) : undefined);
    if (!s || !s.latencies.length) return undefined;
    const sorted = [...s.latencies].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  errorRate(providerId: string, model?: string): number {
    const s = this.stats.get(model ? `${providerId}/${model}` : providerId) ?? (model ? this.stats.get(providerId) : undefined);
    return s ? s.errorEwma : 0;
  }

  snapshot(providerId: string): { p50Ms?: number; errorRate: number; samples: number; lastError?: { at: number; message: string }; lastOk?: number; unavailable: Unavailable[] } {
    const s = this.stats.get(providerId);
    return { p50Ms: this.p50(providerId), errorRate: s?.errorEwma ?? 0, samples: s?.samples ?? 0, lastError: s?.lastError, lastOk: s?.lastOk, unavailable: this.unavailableFor(providerId) };
  }
}
