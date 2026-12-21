import type { ModelSpec, ProviderSpec } from '../../catalogue/schema.js';
import { modelTags } from '../../catalogue/tags.js';
import type { VirtualModelTable } from '../../catalogue/virtual-models.js';
import type { CapacityEngine } from '../../capacity/engine.js';
import type { AvailabilityTracker } from '../../capacity/availability.js';
import type { RoutingPolicy } from '../../config.js';
import { GateError } from '../../gate/errors.js';
import type { HealthTracker } from './health.js';
import type { ProviderSettings } from '../../store/store.js';
import type { PrivacyMode, ProviderKey } from '../../types.js';
import { systemClock, type Clock } from '../../util/time.js';
import type { ProtocolFactory } from '../protocol/factory.js';
import { UpstreamError } from '../protocol/types.js';
import { availabilityMatcher, CAPABILITY_MATCHERS, cooldownMatcher, isFreeTraffic, PROVIDER_MATCHERS, targetName } from './matchers.js';
import type { FreeUseBudget } from '../../capacity/free-use.js';
import { isFreeModel } from '../../catalogue/free.js';
import { availabilityEvent } from './availability-events.js';
import { CapacityReservation, type Reservation } from './reservation.js';
import { defaultScoreFactors, Scorer } from './scoring.js';
import type { CapabilityMatcher, ParsedTarget, PlanInputs, ProviderMatcher, Rejection, RouteContext, RouteRequirements, ScoredCandidate, Target } from './types.js';

export interface RoutePlan {
  requested: string;
  resolved: string;
  candidates: ScoredCandidate[];
  rejected: Rejection[];
}

export interface AttemptRecord {
  provider: string;
  model: string;
  key: string;
  ok: boolean;
  status?: number;
  kind?: string;
  message?: string;
  latencyMs?: number;
}

export interface RouteOutcome {
  candidate: ScoredCandidate;
  attempts: AttemptRecord[];
  predictionMisses: number;
}

/**
 * What the loop does after a retryable failure, by error kind (default: try the next candidate).
 * A stall (no first byte: `timeout`) is retried once — on the next candidate, or on the same one when it is the
 * last — and a second stall ends the request instead of burning every attempt on a stuck upstream.
 */
const stallRetry = (kind: string) => (attempts: AttemptRecord[], last: boolean) =>
  attempts.filter((a) => a.kind === kind).length >= 2 ? 'stop' : last ? 'again' : 'next';
const AFTER_FAILURE: Partial<Record<string, (attempts: AttemptRecord[], last: boolean) => 'next' | 'again' | 'stop'>> = {
  timeout: stallRetry('timeout'),
};

/** Routing failure (no candidates, upstream rejected, all attempts failed). */
export class RouterError extends GateError {
  constructor(
    message: string,
    status: number,
    code: string,
    readonly details: { rejected?: Rejection[]; attempts?: AttemptRecord[]; retryAt?: number; upstream?: UpstreamError } = {},
  ) {
    super(message, status, code);
    this.name = 'RouterError';
  }
}

export interface RouterMetrics {
  requests: number;
  attempts: number;
  predictionMisses: number;
  noCapacity: number;
}

export interface RouterDeps {
  providers: () => Map<string, ProviderSpec>;
  keys: () => ProviderKey[];
  /** The models a provider key offers (live discovery ∪ operator-configured ids ∪ workflow templates). */
  models: (p: ProviderSpec, key: ProviderKey) => ModelSpec[];
  settings: () => Record<string, Partial<ProviderSettings>>;
  policy: () => RoutingPolicy;
  virtualModels: () => VirtualModelTable;
  capacity: CapacityEngine;
  health: HealthTracker;
  /** Provider availability state machine (per provider × key); non-routable states are skipped. */
  availability?: AvailabilityTracker;
  protocols: ProtocolFactory;
  clock?: Clock;
  providerMatchers?: ProviderMatcher[];
  capabilityMatchers?: CapabilityMatcher[];
  scorer?: Scorer;
  /** Daily budget of operator free-use models (`routing.freeUse`). */
  freeUse?: FreeUseBudget;
}

export interface ExecuteOptions<T> extends RouteContext {
  reservation?: Reservation;
  /** Called with the successful value; return upstream latency for health tracking. */
  latencyOf?: (value: T) => number | undefined;
}

/**
 * Candidate order by consumer tier, before the score: paid callers try the operator's primary (paid) providers
 * first, every other class orders by score alone.
 */
const TIER_RANK: Record<'paid' | 'free' | 'none', (c: ScoredCandidate, policy: RoutingPolicy) => number> = {
  paid: (c, policy) => (policy.primaryProviders.includes(c.provider.id) ? 0 : 1),
  free: () => 0,
  none: () => 0,
};

const PRIVACY_RANK: Record<PrivacyMode, number> = { standard: 0, 'no-train': 1, 'local-only': 2 };

/** Picks the stricter of two privacy modes. */
export function stricterPrivacy(a: PrivacyMode | undefined, b: PrivacyMode | undefined): PrivacyMode | undefined {
  if (!a) return b;
  if (!b) return a;
  return PRIVACY_RANK[b] > PRIVACY_RANK[a] ? b : a;
}

/**
 * Capacity-aware router, generic over operations: a CandidateSource expands (provider, key, model)
 * targets, ProviderMatchers and CapabilityMatchers filter them by configuration and tags, a Scorer of
 * weighted ScoreFactors ranks them, and `execute` runs the safety-net fallback loop.
 */
export class Router {
  readonly metrics: RouterMetrics = { requests: 0, attempts: 0, predictionMisses: 0, noCapacity: 0 };
  private readonly affinity = new Map<string, { target: string; until: number }>();
  private readonly clock: Clock;
  private readonly providerMatchers: ProviderMatcher[];
  private readonly capabilityMatchers: CapabilityMatcher[];
  private readonly scorer: Scorer;
  private readonly freeUse?: FreeUseBudget;
  /** Checked after the capacity prediction, so a known capacity reason (e.g. credits depleted) is reported first. */
  private readonly availabilityMatcher?: CapabilityMatcher;

  constructor(private readonly deps: RouterDeps) {
    this.clock = deps.clock ?? systemClock;
    this.providerMatchers = deps.providerMatchers ?? PROVIDER_MATCHERS;
    this.capabilityMatchers = deps.capabilityMatchers ?? [...CAPABILITY_MATCHERS, cooldownMatcher(deps.health)];
    this.availabilityMatcher = deps.availability ? availabilityMatcher(deps.availability) : undefined;
    this.scorer = deps.scorer ?? new Scorer(defaultScoreFactors(deps.health));
    this.freeUse = deps.freeUse;
  }

  // ───────────────────────────── model universe ─────────────────────────────

  /** Models offered by a provider/key: what discovery found for the key (one path for every provider). */
  modelsFor(p: ProviderSpec, key: ProviderKey): ModelSpec[] {
    return this.deps.models(p, key);
  }

  private usableKeys(p: ProviderSpec): ProviderKey[] {
    return this.deps.keys().filter((k) => k.providerId === p.id);
  }

  /** Every (provider, model) currently routable (enabled, keyed, supported), with effective tags. */
  listRoutableModels(): Array<{ id: string; provider: ProviderSpec; model: ModelSpec; tags: ReturnType<typeof modelTags> }> {
    const out = new Map<string, { id: string; provider: ProviderSpec; model: ModelSpec; tags: ReturnType<typeof modelTags> }>();
    const settings = this.deps.settings();
    for (const p of this.deps.providers().values()) {
      if (settings[p.id]?.enabled === false) continue;
      if (!this.deps.protocols.for(p).supported) continue;
      for (const k of this.usableKeys(p)) {
        for (const m of this.modelsFor(p, k)) {
          const id = `${p.id}/${m.id}`;
          if (!out.has(id)) out.set(id, { id, provider: p, model: m, tags: modelTags(m, p) });
        }
      }
    }
    return [...out.values()];
  }

  // ───────────────────────────── planning ─────────────────────────────

  private resolveAlias(model: string): string {
    const aliases = this.deps.policy().aliases;
    let m = model;
    for (let i = 0; i < 3 && aliases[m]; i++) m = aliases[m];
    return m;
  }

  parseTarget(model: string): ParsedTarget {
    const def = this.deps.virtualModels().get(model);
    if (def) return { kind: 'virtual', def };
    // Longest provider-id prefix wins (model ids may themselves contain '/').
    let best: string | undefined;
    for (const id of this.deps.providers().keys()) if (model.startsWith(id + '/') && (!best || id.length > best.length)) best = id;
    if (best) return { kind: 'explicit', providerId: best, modelId: model.slice(best.length + 1) };
    return { kind: 'bare', modelId: model };
  }

  plan(requested: string, req: RouteRequirements, ctx: RouteContext = {}): RoutePlan {
    const resolved = this.resolveAlias(requested || 'auto');
    const target = this.parseTarget(resolved);
    const policy = this.deps.policy();
    const classPrivacy = target.kind === 'virtual' ? target.def.privacy : undefined;
    const inp: PlanInputs = {
      target,
      req,
      ctx,
      policy,
      privacy: stricterPrivacy(stricterPrivacy(policy.privacy, classPrivacy), ctx.privacy) ?? 'standard',
      settings: this.deps.settings(),
      freeOnly: isFreeTraffic(target, ctx),
      freeUse: this.freeUse,
    };
    const rejected: Rejection[] = [];
    const candidates: ScoredCandidate[] = [];
    const reject = (target: string, v: { reason: string; silent?: boolean; retryAt?: number }) => {
      if (!v.silent) rejected.push({ target, reason: v.reason, retryAt: v.retryAt });
    };

    for (const p of this.deps.providers().values()) {
      if (target.kind === 'explicit' && p.id !== target.providerId) continue;
      const keys = this.usableKeys(p);
      if (!keys.length) {
        if (target.kind === 'explicit') rejected.push({ target: p.id, reason: 'no API key configured' });
        continue;
      }
      const protocol = this.deps.protocols.for(p);
      const pv = this.providerMatchers.map((m) => m.match(p, protocol, inp)).find((v) => v);
      if (pv) {
        reject(p.id, pv);
        continue;
      }
      for (const key of keys) {
        for (const model of this.modelsFor(p, key)) {
          const t: Target = { provider: p, key, model, protocol, tags: modelTags(model, p) };
          const mv = this.capabilityMatchers.map((m) => m.match(t, inp)).find((v) => v);
          if (mv) {
            reject(mv.retryAt ? `${targetName(t)}#${key.label}` : targetName(t), mv);
            continue;
          }
          const check = this.deps.capacity.check(p, key, model.id, req.estTokens, policy.safetyMargin);
          if (!check.ok) {
            rejected.push({ target: `${targetName(t)}#${key.label}`, reason: `capacity: ${check.reason}`, retryAt: check.state.exhaustedUntil ?? check.state.windowResetsAt });
            continue;
          }
          const av = this.availabilityMatcher?.match(t, inp);
          if (av) {
            rejected.push({ target: `${targetName(t)}#${key.label}`, reason: av.reason, retryAt: av.retryAt });
            continue;
          }
          const withCap = { ...t, capacity: check.state };
          candidates.push({ ...withCap, score: this.scorer.score(withCap, inp) });
        }
      }
    }

    if (ctx.sessionId) {
      const a = this.affinity.get(ctx.sessionId);
      if (a && a.until > this.clock()) {
        const hit = candidates.find((c) => this.targetId(c) === a.target);
        if (hit) hit.affinity = true;
      }
    }
    const rank = TIER_RANK[ctx.tier ?? 'none'];
    candidates.sort((a, b) => Number(!!b.affinity) - Number(!!a.affinity) || rank(a, policy) - rank(b, policy) || b.score - a.score);
    return { requested, resolved, candidates, rejected };
  }

  private targetId(c: Target): string {
    return `${c.provider.id}|${c.key.id}|${c.model.id}`;
  }

  // ───────────────────────────── execution ─────────────────────────────

  private ensureCandidates(plan: RoutePlan, op: string): void {
    if (plan.candidates.length) return;
    const capacity = plan.rejected.filter((r) => r.reason.startsWith('capacity'));
    if (capacity.length) {
      this.metrics.noCapacity++;
      const retryAt = capacity.map((r) => r.retryAt).filter((x): x is number => !!x).sort((a, b) => a - b)[0];
      throw new RouterError(`no provider has predicted headroom for ${plan.requested}`, 503, 'no_capacity', { rejected: plan.rejected, retryAt });
    }
    const virtual = this.parseTarget(plan.resolved).kind === 'virtual';
    if (!virtual && !plan.rejected.length) {
      throw new RouterError(`model ${plan.requested} is not available (no configured provider offers it)`, 404, 'model_not_found', { rejected: plan.rejected });
    }
    const hint = this.deps.keys().length ? '' : ' — no provider keys or local runtimes are configured (run `suprov init`)';
    throw new RouterError(`no eligible ${op} provider for ${plan.requested}${hint}`, virtual ? 503 : 400, 'no_eligible_provider', { rejected: plan.rejected });
  }

  private onFailure(c: ScoredCandidate, err: unknown, attempts: AttemptRecord[], started: number): UpstreamError {
    const e = err instanceof UpstreamError ? err : new UpstreamError((err as Error)?.message ?? String(err), 'network');
    const LEARN: Partial<Record<string, () => void>> = {
      rate_limit: () => this.deps.capacity.recordRateLimited(c.provider, c.key, c.model.id, e.headers, e.quotaHint),
      quota: () => this.deps.capacity.recordCreditsDepleted(c.provider, c.key),
    };
    LEARN[e.kind]?.();
    const ev = availabilityEvent(e, this.clock(), c.provider.limitScope);
    if (ev) this.deps.availability?.observe(c.provider.id, c.key.id, ev);
    this.deps.health.recordFailure(c.provider.id, c.model.id, e.message);
    this.deps.health.learn(c.provider.id, c.key.id, c.model.id, e, this.deps.policy());
    attempts.push({ provider: c.provider.id, model: c.model.id, key: c.key.label, ok: false, status: e.status, kind: e.kind, message: e.message, latencyMs: Math.round(performance.now() - started) });
    return e;
  }

  private stale(c: ScoredCandidate, req: RouteRequirements): boolean {
    if (this.deps.availability && !this.deps.availability.routable(c.provider.id, c.key.id)) return true;
    return !this.deps.capacity.check(c.provider, c.key, c.model.id, req.estTokens, this.deps.policy().safetyMargin).ok;
  }

  private remember(ctx: RouteContext, c: ScoredCandidate): void {
    const ttl = this.deps.policy().sessionAffinityTtlSec;
    if (!ctx.sessionId || ttl <= 0) return;
    this.affinity.set(ctx.sessionId, { target: this.targetId(c), until: this.clock() + ttl * 1000 });
    if (this.affinity.size > 10_000) {
      const now = this.clock();
      for (const [k, v] of this.affinity) if (v.until < now) this.affinity.delete(k);
    }
  }

  /**
   * Plans and runs `call` against candidates in score order. Fallback to the next candidate happens only
   * on retryable failures, each counted as a prediction miss. Capacity is reserved per attempt.
   */
  async execute<T>(requested: string, req: RouteRequirements, call: (c: ScoredCandidate) => Promise<T>, opts: ExecuteOptions<T> = {}): Promise<{ value: T; outcome: RouteOutcome; plan: RoutePlan }> {
    const plan = this.plan(requested, req, opts);
    this.metrics.requests++;
    this.ensureCandidates(plan, req.op);
    const reservation = opts.reservation ?? new ImmediateReservation(this.deps.capacity, req.estTokens);
    const policy = this.deps.policy();
    const max = isFreeTraffic(this.parseTarget(plan.resolved), opts) ? Math.max(policy.maxAttempts, policy.freeMaxAttempts) : policy.maxAttempts;
    const attempts: AttemptRecord[] = [];
    let misses = 0;
    let lastErr: UpstreamError | undefined;
    const queue = [...plan.candidates];
    for (let i = 0; i < queue.length; i++) {
      const c = queue[i];
      if (opts.signal?.aborted || attempts.length >= max) break;
      // A failure earlier in this loop may have taken the key out (429 on a key-wide limit, 401, open circuit):
      // its other models are skipped without spending an attempt.
      if (attempts.length && queue.indexOf(c) === i && this.stale(c, req)) continue;
      this.metrics.attempts++;
      reservation.reserve(c, req.estTokens);
      const started = performance.now();
      try {
        const value = await call(c);
        const latency = opts.latencyOf?.(value) ?? performance.now() - started;
        attempts.push({ provider: c.provider.id, model: c.model.id, key: c.key.label, ok: true, latencyMs: Math.round(performance.now() - started) });
        this.deps.health.recordSuccess(c.provider.id, c.model.id, latency, c.key.id);
        this.deps.availability?.observe(c.provider.id, c.key.id, { kind: 'success' });
        if (this.freeUse?.flagged(c.provider, c.model) && !isFreeModel(c.provider, c.model)) this.freeUse.record(c.provider, c.key);
        this.remember(opts, c);
        return { value, outcome: { candidate: c, attempts, predictionMisses: misses }, plan };
      } catch (err) {
        reservation.release(c);
        lastErr = this.onFailure(c, err, attempts, started);
        if (!lastErr.retryable) throw new RouterError(lastErr.message, lastErr.status || 400, 'upstream_rejected', { attempts, upstream: lastErr });
        // A stall (no first byte) is retried once on the next candidate; a second stall ends the request.
        const after = AFTER_FAILURE[lastErr.kind]?.(attempts, i === queue.length - 1) ?? 'next';
        if (after === 'stop') break;
        if (after === 'again') queue.push(c);
        misses++;
        this.metrics.predictionMisses++;
      }
    }
    const status = lastErr?.kind === 'rate_limit' ? 429 : 502;
    throw new RouterError(`all ${attempts.length} attempt(s) failed${lastErr ? `: ${lastErr.message}` : ''}`, status, 'upstream_failed', { attempts, rejected: plan.rejected, upstream: lastErr });
  }
}

/** Used when no gate reservation is supplied (direct router use): settles with the estimate. */
class ImmediateReservation extends CapacityReservation {
  constructor(
    capacity: CapacityEngine,
    private readonly est: number,
  ) {
    super(capacity);
  }
  override reserve(t: Target, estTokens: number): void {
    super.reserve(t, estTokens);
    super.settle(t, this.est);
  }
}
