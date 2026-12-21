import type { ModelSpec, ProviderSpec, WorkflowTemplate } from '../catalogue/schema.js';
import type { Protocol } from '../dispatch/protocol/protocol.js';
import { UpstreamError, type ListModelsResult } from '../dispatch/protocol/types.js';
import type { Store } from '../store/store.js';
import type { ProviderKey } from '../types.js';
import type { Logger } from '../util/log.js';
import { systemClock, type Clock } from '../util/time.js';
import { describeModel, type ModelFacts } from './describe.js';

/** The last discovery of one (provider, key), persisted so restarts keep it. */
export interface DiscoveryRecord {
  /** Model ids the provider listed at the last successful discovery. */
  models: string[];
  facts: Record<string, ModelFacts>;
  /** False when the provider API has no listing (models come from operator configuration). */
  listed: boolean;
  /** What the listing meant, when the discovery strategy reported it (tiered discovery). */
  scope?: 'callable' | 'catalogue';
  /** Last successful discovery (absent: never succeeded, so the key offers no discovered models). */
  discoveredAt?: number;
  attemptedAt: number;
  /** Error of the last attempt, when it failed. */
  error?: string;
}

export type DiscoveryState = 'discovered' | 'not-listable' | 'not-yet-discovered' | 'needs-models';

export interface KeyDiscoveryStatus {
  keyId: string;
  state: DiscoveryState;
  /** Strategy (model-listing codec id); `none` when the API has no listing. */
  strategy: string;
  modelCount: number;
  discoveredAt?: number;
  attemptedAt?: number;
  error?: string;
  /** What the operator should do (e.g. configure model ids for a catalogue-style listing). */
  hint?: string;
}

export interface ModelDiscoveryDeps {
  store: Store;
  protocol: (p: ProviderSpec) => Protocol;
  provider: (id: string) => ProviderSpec | undefined;
  /** Operator-configured model ids (user configuration, e.g. for APIs without a listing). */
  configured: (p: ProviderSpec, key: ProviderKey) => string[];
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
  timeoutMs?: number;
  /** Called after a successful discovery of one (provider, key) (e.g. to clear routing cooldowns). */
  onDiscovered?: (providerId: string, keyId: string) => void;
}

/** What one discovery attempt produced (the raw listing when it succeeded). */
export type DiscoveryOutcome = { ok: true; result: ListModelsResult } | { ok: false; error: UpstreamError };

const KV_PREFIX = 'models:';
/** Discovery strategy id of APIs without a model listing. */
export const NO_LISTING = 'none';
const scopeOf = (providerId: string, keyId: string) => `${providerId}|${keyId}`;

/** Hint shown for a key of a catalogue-listing provider with no configured model ids. */
export const NEEDS_MODELS_HINT = "this provider's listing is a catalogue, not what the key can call: configure your deployment names (comma-separated) in the key's models field";

interface StateInputs {
  rec?: DiscoveryRecord;
  strategy: string;
  /** The provider lists a catalogue rather than what the key can call (catalogue `listing: catalogue`). */
  catalogue: boolean;
  configured: string[];
}

/** Discovery state → what it means for the key's universe. Data, not branches; the first match wins. */
const STATE_OF: Array<{ state: DiscoveryState; when: (i: StateInputs) => boolean; hint?: string }> = [
  { state: 'needs-models', when: (i) => i.catalogue && !i.configured.length, hint: NEEDS_MODELS_HINT },
  { state: 'not-listable', when: (i) => i.strategy === NO_LISTING || i.rec?.listed === false },
  { state: 'not-yet-discovered', when: (i) => !i.rec?.discoveredAt },
  { state: 'discovered', when: () => true },
];

/**
 * Which ids make up a key's universe. Operator-configured ids win over the listing (a listing may include models
 * the key cannot call, e.g. a catalogue of undeployed models); a catalogue listing alone offers nothing.
 */
const UNIVERSE: Array<{ when: (i: StateInputs) => boolean; ids: (i: StateInputs) => string[] }> = [
  { when: (i) => i.configured.length > 0, ids: (i) => i.configured },
  { when: (i) => i.catalogue, ids: () => [] },
  { when: () => true, ids: (i) => (i.rec?.discoveredAt ? i.rec.models : []) },
];

/** A tiered strategy's report of what it listed wins over the catalogue's static `listing`. */
const isCatalogue = (p: ProviderSpec, rec?: DiscoveryRecord) => (rec?.scope ?? p.listing) === 'catalogue';

function workflowModel(t: WorkflowTemplate): ModelSpec {
  return { id: t.name, displayName: t.description, capabilities: {}, tags: t.tags, free: true };
}

/**
 * The model universe. A provider's models are what live discovery returned for each key (via the provider's
 * ModelDiscovery strategy: its protocol's model-listing codec), plus operator-configured model ids and workflow
 * templates. Catalogue `modelHints` only enrich those ids. Discovery runs off the request path (key add/test,
 * start-up, periodic refresh) and is persisted per key.
 */
export class ModelDiscovery {
  private readonly records = new Map<string, DiscoveryRecord>();
  /**
   * Described models per (provider spec, key): rebuilt when the provider spec object changes (catalogue reload),
   * the key changes (fields, configured ids) or its discovery record is replaced. Planning reads this per request.
   */
  private readonly cache = new WeakMap<ProviderSpec, Map<string, { fingerprint: string; record?: DiscoveryRecord; models: ModelSpec[] }>>();
  private readonly inflight = new Map<string, Promise<DiscoveryOutcome>>();
  private readonly clock: Clock;
  private timer?: NodeJS.Timeout;

  constructor(private readonly deps: ModelDiscoveryDeps) {
    this.clock = deps.clock ?? systemClock;
  }

  // ───────────────────────────── universe ─────────────────────────────

  /** Every model the key offers, enriched by hints and listing facts. Empty until discovery succeeds. */
  models(p: ProviderSpec, key: ProviderKey): ModelSpec[] {
    const rec = this.records.get(scopeOf(p.id, key.id));
    const configured = this.deps.configured(p, key);
    const fingerprint = `${key.baseUrl ?? ''}|${JSON.stringify(key.fields ?? {})}|${configured.join(',')}`;
    let byKey = this.cache.get(p);
    if (!byKey) this.cache.set(p, (byKey = new Map()));
    const hit = byKey.get(key.id);
    if (hit && hit.record === rec && hit.fingerprint === fingerprint) return hit.models;
    const models = this.describeAll(p, { rec, configured, strategy: '', catalogue: isCatalogue(p, rec) });
    byKey.set(key.id, { fingerprint, record: rec, models });
    return models;
  }

  /** The key's universe (see UNIVERSE); listing facts (context length, pricing…) still enrich configured ids. */
  private describeAll(p: ProviderSpec, i: StateInputs): ModelSpec[] {
    const ids = UNIVERSE.find((u) => u.when(i))!.ids(i);
    const out = new Map<string, ModelSpec>();
    for (const id of ids) if (!out.has(id)) out.set(id, describeModel(p, id, i.rec?.facts[id]));
    for (const t of p.workflows ?? []) if (!out.has(t.name)) out.set(t.name, workflowModel(t));
    return [...out.values()];
  }

  ids(p: ProviderSpec, key: ProviderKey): string[] {
    return this.models(p, key).map((m) => m.id);
  }

  /** A model's spec on a provider (any key's listing facts), for pricing/limits lookups outside routing. */
  describe(p: ProviderSpec, modelId: string): ModelSpec {
    const workflow = p.workflows?.find((t) => t.name === modelId);
    if (workflow) return workflowModel(workflow);
    const facts = [...this.records.entries()].find(([s, r]) => s.startsWith(`${p.id}|`) && r.facts[modelId])?.[1].facts[modelId];
    return describeModel(p, modelId, facts);
  }

  status(p: ProviderSpec, key: ProviderKey): KeyDiscoveryStatus {
    const rec = this.records.get(scopeOf(p.id, key.id));
    const strategy = this.deps.protocol(p).discovery;
    const s = STATE_OF.find((x) => x.when({ rec, strategy, catalogue: isCatalogue(p, rec), configured: this.deps.configured(p, key) }))!;
    return {
      keyId: key.id,
      state: s.state,
      hint: s.hint,
      strategy,
      modelCount: this.models(p, key).length,
      discoveredAt: rec?.discoveredAt,
      attemptedAt: rec?.attemptedAt,
      error: rec?.error,
    };
  }

  // ───────────────────────────── discovery ─────────────────────────────

  /** Loads persisted discovery records for these keys (start-up, key reload). */
  async load(keys: ProviderKey[]): Promise<void> {
    await Promise.all(
      keys.map(async (k) => {
        const scope = scopeOf(k.providerId, k.id);
        if (this.records.has(scope)) return;
        const rec = await this.deps.store.getKv<DiscoveryRecord | null>(KV_PREFIX + scope).catch(() => undefined);
        if (rec) this.records.set(scope, rec);
      }),
    );
  }

  /** Records a listing obtained elsewhere (e.g. a local-runtime probe) as a successful discovery. */
  async record(p: ProviderSpec, key: ProviderKey, result: ListModelsResult): Promise<void> {
    const now = this.clock();
    await this.save(scopeOf(p.id, key.id), { models: result.models, facts: result.facts ?? {}, listed: result.listed, scope: result.scope, discoveredAt: now, attemptedAt: now });
    this.deps.onDiscovered?.(p.id, key.id);
  }

  /** Runs the provider's discovery strategy for one key (deduplicated while in flight). */
  discover(p: ProviderSpec, key: ProviderKey, timeoutMs = this.deps.timeoutMs ?? 10_000): Promise<DiscoveryOutcome> {
    const scope = scopeOf(p.id, key.id);
    const running = this.inflight.get(scope);
    if (running) return running;
    const run = this.attempt(p, key, scope, timeoutMs).finally(() => this.inflight.delete(scope));
    this.inflight.set(scope, run);
    return run;
  }

  private async attempt(p: ProviderSpec, key: ProviderKey, scope: string, timeoutMs: number): Promise<DiscoveryOutcome> {
    const protocol = this.deps.protocol(p);
    const prev = this.records.get(scope);
    const now = this.clock();
    try {
      const result = await protocol.listModels({ provider: p, key, fetch: this.deps.fetch, timeoutMs });
      await this.save(scope, { models: result.models, facts: result.facts ?? {}, listed: result.listed, scope: result.scope, discoveredAt: now, attemptedAt: now });
      this.deps.onDiscovered?.(p.id, key.id);
      return { ok: true, result };
    } catch (err) {
      const error = err instanceof UpstreamError ? err : new UpstreamError((err as Error)?.message ?? String(err), 'network');
      // A failed refresh keeps the last successful list; a key that never succeeded keeps offering nothing.
      await this.save(scope, { models: prev?.models ?? [], facts: prev?.facts ?? {}, listed: prev?.listed ?? true, scope: prev?.scope, discoveredAt: prev?.discoveredAt, attemptedAt: now, error: error.message });
      this.deps.logger?.warn('model discovery failed', { provider: p.id, key: key.id, error: error.message });
      return { ok: false, error };
    }
  }

  /** Discovers every key whose protocol is routable (start-up and periodic refresh). */
  async refreshAll(keys: ProviderKey[]): Promise<void> {
    await Promise.all(
      keys.map(async (k) => {
        const p = this.deps.provider(k.providerId);
        if (p && this.deps.protocol(p).supported) await this.discover(p, k);
      }),
    );
  }

  /** Refreshes every `intervalMs` (±10% jitter so replicas and keys do not align). */
  start(keys: () => ProviderKey[], intervalMs: number): void {
    this.stop();
    if (intervalMs <= 0) return;
    const schedule = () => {
      const jitter = intervalMs * 0.1 * (Math.random() * 2 - 1);
      this.timer = setTimeout(() => void this.refreshAll(keys()).finally(schedule), Math.max(1, intervalMs + jitter));
      this.timer.unref?.();
    };
    schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  async forget(keyId: string): Promise<void> {
    for (const scope of [...this.records.keys()].filter((s) => s.endsWith(`|${keyId}`))) {
      this.records.delete(scope);
      await this.deps.store.setKv(KV_PREFIX + scope, null).catch(() => {});
    }
  }

  private async save(scope: string, rec: DiscoveryRecord): Promise<void> {
    this.records.set(scope, rec);
    await this.deps.store.setKv(KV_PREFIX + scope, rec).catch((err: Error) => this.deps.logger?.warn('could not persist model discovery', { scope, error: err.message }));
  }
}
