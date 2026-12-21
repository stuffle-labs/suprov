import { join } from 'node:path';
import { loadCatalogue, builtinProvidersDir, type CatalogueIssue } from './catalogue/loader.js';
import { buildKeyGuides, guidesDirOf, loadKeyGuides, type KeyGuideEntry, type KeyGuideView } from './catalogue/key-guides.js';
import { isLocalProvider, type ProviderSpec } from './catalogue/schema.js';
import { hintMatches } from './models/describe.js';
import { offeredModels, type OfferedModel } from './models/offered.js';
import { diagnoseFailure, diagnoseSuccess } from './models/diagnosis.js';
import { fieldProblems, fieldView, type FieldView } from './catalogue/fields.js';
import { availabilityEvent } from './dispatch/routing/availability-events.js';
import { RoutingPolicy, type RoutingPolicyPatch, type SuprovConfig } from './config.js';
import { VirtualModelTable, type VirtualModelDefInput } from './catalogue/virtual-models.js';
import { ProtocolFactory } from './dispatch/protocol/factory.js';
import { UpstreamError, type ListModelsResult } from './dispatch/protocol/types.js';
import type { ModelGateRule } from './dispatch/protocol/model-gate.js';
import { ComfyQueueSignalReader } from './dispatch/protocol/quota.js';
import { loadWorkflowTemplates } from './dispatch/workflow/templates.js';
import { Router } from './dispatch/routing/router.js';
import { HealthTracker } from './dispatch/routing/health.js';
import { composeGate } from './gate/composition.js';
import type { Gate } from './gate/gate.js';
import type { AnyOperation } from './gate/operation.js';
import type { GateContext } from './gate/context.js';
import { ArtifactStore, UrlSigner } from './gate/security/artifacts.js';
import type { Resolver } from './gate/security/ssrf.js';
import type { WorkflowRuns } from './dispatch/handlers/workflow.js';
import { CapacityEngine } from './capacity/engine.js';
import { CapacityPoller, type PollTarget } from './capacity/poller.js';
import { AvailabilityTracker } from './capacity/availability.js';
import { FreeUseBudget } from './capacity/free-use.js';
import { availabilityReport, type AvailabilityReport } from './capacity/availability-report.js';
import { getProbeParser } from './capacity/probes.js';
import type { CapacityState, CreditsSnapshot } from './capacity/types.js';
import type { AvailabilityEvent } from './capacity/availability.js';
import type { AuthProvider, EditionContext, EditionPlugin, PolicySource, Telemetry } from './edition/types.js';
import { publicEdition } from './edition/public.js';
import type { AddKeyInput, KeySource } from './secrets/keystore.js';
import type { ProviderSettings, Store } from './store/store.js';
import type { KeyValidation, MaskedKey, ProviderKey } from './types.js';
import { ModelDiscovery, type KeyDiscoveryStatus } from './models/discovery.js';
import { createLogger, type Logger } from './util/log.js';
import { systemClock, type Clock } from './util/time.js';

export interface GatewayOptions {
  config: SuprovConfig;
  store: Store;
  masterKey: Buffer;
  home: string;
  edition?: EditionPlugin;
  logger?: Logger;
  /** Provider catalogue directories (default: built-in + <home>/providers). */
  providerDirs?: string[];
  /** Pre-built providers (tests). Overrides providerDirs. */
  providers?: ProviderSpec[];
  clock?: Clock;
  fetch?: typeof fetch;
  /** Local runtime discovery host (default 127.0.0.1). */
  localHost?: string;
  upstreamTimeoutMs?: number;
  /** DNS resolver for SSRF checks (tests). */
  resolver?: Resolver;
}

export interface LocalRuntime {
  providerId: string;
  baseUrl: string;
  models: string[];
}

export interface ProviderView {
  id: string;
  displayName: string;
  apiStyle: string;
  freeTier: string;
  status: string;
  local: boolean;
  supported: boolean;
  /** Protocol operations this provider can serve. */
  operations: string[];
  enabled: boolean;
  priority: number;
  configured: boolean;
  policy: ProviderSpec['policy'];
  limits: ProviderSpec['limits'];
  signupUrl?: string;
  keysUrl?: string;
  /** Per-key fields from the catalogue (label, required, default, pattern, example, options). */
  authFields: FieldView[];
  /** Vendor family and surface (e.g. Google: AI Studio vs Vertex), for the surface chooser. */
  family?: ProviderSpec['family'];
  keyOptional: boolean;
  /** Model discovery strategy (`none`: the API has no listing; model ids come from operator configuration). */
  discovery: string;
  /** `catalogue`: the listing is not what a key can call, so keys need configured model ids (deployment names). */
  listing: ProviderSpec['listing'];
  /** Models offered (max over keys). 0 until a key is added and discovery succeeds. */
  modelCount: number;
  /** Discovery status per key (state, last success, last error). */
  modelDiscovery: KeyDiscoveryStatus[];
  /** Which models may be called at all (null: no gate). */
  modelGate: ModelGateRule | null;
  health: ReturnType<HealthTracker['snapshot']>;
  capacity: CapacityState[];
}

const IMPLICIT_PREFIX = 'local:';

export class Gateway {
  readonly config: SuprovConfig;
  readonly store: Store;
  readonly logger: Logger;
  readonly edition: EditionPlugin;
  readonly protocols = new ProtocolFactory();
  readonly health: HealthTracker;
  readonly capacity: CapacityEngine;
  /** Availability state machine per (provider, key): available, rate-limited, exhausted, suspended, failing, auth-failed. */
  readonly availability: AvailabilityTracker;
  /** Daily budget of operator free-use models (`routing.freeUse`). */
  readonly freeUse: FreeUseBudget;
  readonly router: Router;
  /** The model universe: live discovery per key, persisted and refreshed in the background. */
  readonly models: ModelDiscovery;
  readonly poller: CapacityPoller;
  readonly artifacts: ArtifactStore;
  /** The single entry point for every inbound operation (built in `init`). */
  gate!: Gate;
  workflowRuns!: WorkflowRuns;
  virtualModels: VirtualModelTable;
  readonly clock: Clock;
  readonly home: string;
  catalogueIssues: CatalogueIssue[] = [];
  auth!: AuthProvider;
  telemetry: Telemetry = { event() {} };
  keySource!: KeySource;

  private providers = new Map<string, ProviderSpec>();
  private guides = new Map<string, KeyGuideEntry>();
  private keys: ProviderKey[] = [];
  private implicitKeys: ProviderKey[] = [];
  private settings: Record<string, Partial<ProviderSettings>> = {};
  private policy: RoutingPolicy;
  private policySource?: PolicySource;
  private unsubscribePolicy?: () => void;
  private readonly fetchImpl?: typeof fetch;
  private started = false;
  readonly localRuntimes: LocalRuntime[] = [];

  constructor(private readonly opts: GatewayOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.home = opts.home;
    this.logger = opts.logger ?? createLogger();
    this.edition = opts.edition ?? publicEdition;
    this.clock = opts.clock ?? systemClock;
    this.fetchImpl = opts.fetch;
    this.policy = RoutingPolicy.parse(opts.config.routing ?? {});
    this.health = new HealthTracker(this.clock);
    this.models = new ModelDiscovery({
      store: this.store,
      protocol: (p) => this.protocols.for(p),
      provider: (id) => this.providers.get(id),
      configured: (p, key) => this.configuredModels(p, key),
      fetch: opts.fetch,
      clock: this.clock,
      logger: this.logger,
      timeoutMs: opts.config.modelDiscovery.timeoutMs,
      onDiscovered: (providerId, keyId) => this.health.clear(providerId, keyId),
    });
    this.capacity = new CapacityEngine(() => this.providers, { clock: this.clock, store: this.store, modelsOf: (p, key) => this.models.ids(p, key) });
    this.availability = new AvailabilityTracker({ store: this.store, clock: this.clock });
    this.virtualModels = new VirtualModelTable(undefined, opts.config.virtualModels as VirtualModelDefInput[]);
    this.artifacts = new ArtifactStore(new UrlSigner(), { ttlMs: opts.config.gate.artifactTtlSec * 1000, clock: this.clock });
    this.freeUse = new FreeUseBudget(() => this.policy.freeUse, (p, key) => this.capacity.credits(p.id, key.id)?.remainingCredits, this.clock);
    this.router = new Router({
      providers: () => this.providers,
      keys: () => [...this.keys, ...this.implicitKeys],
      models: (p, key) => this.models.models(p, key),
      settings: () => this.settings,
      policy: () => this.policy,
      virtualModels: () => this.virtualModels,
      capacity: this.capacity,
      health: this.health,
      availability: this.availability,
      freeUse: this.freeUse,
      protocols: this.protocols,
      clock: this.clock,
    });
    this.poller = new CapacityPoller({
      targets: () => this.allKeys().map((key) => ({ provider: this.providers.get(key.providerId)!, key })).filter((t) => t.provider),
      pollable: (t) => this.pollable(t),
      probe: (t) => this.probe(t),
      headroom: (t) => this.capacity.keyHeadroom(t.provider, t.key),
      wakeAt: (t) => this.availability.nextProbeAt(t.provider.id, t.key.id),
      concurrency: opts.config.poller.concurrency,
      clock: this.clock,
      logger: this.logger,
    });
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async init(): Promise<void> {
    await this.store.init();
    this.loadProviders();
    const ectx: EditionContext = { config: this.config, store: this.store, masterKey: this.opts.masterKey, logger: this.logger, home: this.home };
    this.keySource = await this.edition.keySource(ectx);
    this.auth = this.edition.auth(ectx);
    this.telemetry = this.edition.telemetry?.(ectx) ?? this.telemetry;
    this.policySource = this.edition.policySource?.(ectx);
    await this.reloadPolicy();
    this.unsubscribePolicy = this.policySource?.subscribe?.(() => void this.reloadPolicy());
    this.applySettings(await this.store.getProviderSettings());
    await this.reloadKeys();
    await this.capacity.load();
    await this.availability.load();
    const { gate, runs } = composeGate(
      {
        config: () => this.config,
        policy: () => this.policy,
        store: this.store,
        logger: this.logger,
        telemetry: () => this.telemetry,
        edition: this.edition,
        router: this.router,
        capacity: this.capacity,
        virtualModels: () => this.virtualModels,
        artifacts: this.artifacts,
        fetch: this.fetchImpl,
        upstreamTimeoutMs: this.opts.upstreamTimeoutMs,
        streamIdleTimeoutMs: this.config.streamIdleTimeoutMs,
        firstByteTimeoutMs: this.config.firstByteTimeoutMs,
        bufferedFirstByte: this.config.bufferedFirstByteTimeout,
        clock: this.clock,
        resolver: this.opts.resolver,
      },
      this.edition.gateStages?.(this) ?? [],
    );
    this.gate = gate;
    this.workflowRuns = runs;
  }

  /** Runs an operation through the gate. HTTP handlers and other entry points must use only this. */
  execute(op: AnyOperation): Promise<GateContext> {
    return this.gate.execute(op);
  }

  /** Background work: local discovery, model discovery (now and periodically), poller. Never blocks request handling. */
  async start(): Promise<void> {
    if (this.config.discoverLocal) await this.discoverLocal();
    this.started = true;
    void this.refreshDiscoveredModels();
    this.models.start(() => this.allKeys(), this.config.modelDiscovery.refreshHours * 3_600_000);
    if (this.config.poller.enabled) this.poller.start();
    await this.edition.onStart?.(this);
  }

  async stop(): Promise<void> {
    this.poller.stop();
    this.models.stop();
    this.unsubscribePolicy?.();
    await this.edition.onStop?.();
    await this.capacity.close();
    await this.availability.close();
    await this.store.close();
  }

  loadProviders(): void {
    if (this.opts.providers) {
      this.providers = new Map(this.opts.providers.filter((p) => p.status !== 'retired').map((p) => [p.id, p]));
      this.attachWorkflowTemplates();
      return;
    }
    const dirs = this.opts.providerDirs ?? [builtinProvidersDir(), join(this.home, 'providers')];
    const cat = loadCatalogue({ dirs });
    this.providers = cat.providers;
    const guides = loadKeyGuides(dirs.map(guidesDirOf));
    this.guides = guides.guides;
    this.catalogueIssues = [...cat.issues, ...guides.issues];
    for (const i of this.catalogueIssues) this.logger.warn('invalid provider file skipped', { file: i.file, error: i.message });
    this.attachWorkflowTemplates();
  }

  /**
   * Merges workflow templates from the workflows directory into providers whose protocol runs workflows
   * (the model universe exposes each template as a model carrying the template's tags).
   */
  attachWorkflowTemplates(dir = this.config.workflowsDir ?? join(this.home, 'workflows')): void {
    const { templates, issues } = loadWorkflowTemplates(dir);
    for (const i of issues) this.logger.warn('invalid workflow template skipped', { file: i.file, error: i.message });
    for (const [id, p] of this.providers) {
      const proto = this.protocols.for(p);
      if (!proto.supports('workflow')) continue;
      const mine = templates.filter((t) => !t.providers || t.providers.includes(id));
      const byName = new Map([...(p.workflows ?? []), ...mine].map((t) => [t.name, t]));
      this.providers.set(id, { ...p, workflows: [...byName.values()] });
    }
  }

  getProviders(): Map<string, ProviderSpec> {
    return this.providers;
  }

  /** Key-procurement guides for every catalogued provider, ranked by free capacity per minute of effort. */
  keyGuides(): KeyGuideView[] {
    return buildKeyGuides(this.providers.values(), this.guides);
  }

  getProvider(id: string): ProviderSpec | undefined {
    return this.providers.get(id);
  }

  // ───────────────────────────── policy ─────────────────────────────

  getPolicy(): RoutingPolicy {
    return this.policy;
  }

  async reloadPolicy(): Promise<void> {
    const override = (await this.policySource?.get()) ?? {};
    this.policy = RoutingPolicy.parse({ ...this.config.routing, ...override, weights: { ...this.config.routing.weights, ...(override.weights ?? {}) } });
  }

  async setPolicy(patch: RoutingPolicyPatch): Promise<RoutingPolicy> {
    const current = (await this.policySource?.get()) ?? {};
    const merged = { ...current, ...patch, weights: { ...(current.weights ?? {}), ...(patch.weights ?? {}) } };
    RoutingPolicy.parse({ ...this.config.routing, ...merged });
    if (!this.policySource?.put) throw new Error('routing policy is read-only in this edition');
    await this.policySource.put(merged);
    await this.reloadPolicy();
    return this.policy;
  }

  // ───────────────────────────── providers settings ─────────────────────────────

  async setProviderSettings(id: string, s: Partial<ProviderSettings>): Promise<void> {
    await this.store.putProviderSettings(id, s);
    this.applySettings(await this.store.getProviderSettings());
  }

  /** Re-reads provider settings from the store (e.g. after an edition changed what the store derives them from). */
  async reloadSettings(): Promise<void> {
    this.applySettings(await this.store.getProviderSettings());
  }

  /** Provider settings take effect here, model gates included (enforced at the transport on the next call). */
  private applySettings(s: Record<string, Partial<ProviderSettings>>): void {
    this.settings = s;
    this.protocols.gates.load(s);
  }

  /** The model gate of a provider (null: every model allowed). */
  modelGate(providerId: string): ModelGateRule | null {
    return this.protocols.gates.rule(providerId) ?? null;
  }

  getSettings(): Record<string, Partial<ProviderSettings>> {
    return this.settings;
  }

  // ───────────────────────────── keys ─────────────────────────────

  allKeys(): ProviderKey[] {
    return [...this.keys, ...this.implicitKeys];
  }

  async reloadKeys(): Promise<void> {
    const before = new Map(this.keys.map((k) => [k.id, k.secret]));
    this.keys = (await this.keySource.list()).filter((k) => this.providers.has(k.providerId));
    // A secret rotated under the same key id is a new credential: its old state (auth-failed, open circuit, credits
    // depleted, cooldowns) said nothing about it.
    const rotated = this.keys.filter((k) => before.has(k.id) && before.get(k.id) !== k.secret);
    for (const k of rotated) {
      this.availability.observe(k.providerId, k.id, { kind: 'reset', reason: 'credential rotated' });
      this.capacity.reset(k.providerId, k.id);
      this.health.clear(k.providerId, k.id);
    }
    await this.models.load(this.keys);
    // Keys that appear after start-up (external key sources), and rotated ones, are discovered in the background.
    if (this.started) void this.models.refreshAll(this.keys.filter((k) => !before.has(k.id) || rotated.includes(k)));
  }

  /**
   * Operator-configured model ids (user configuration, for APIs without a model listing): the provider's
   * `providerModels` config entry plus the key's comma-separated `models` field.
   */
  private configuredModels(p: ProviderSpec, key: ProviderKey): string[] {
    const own = (key.fields?.models ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return [...new Set([...(this.config.providerModels[p.id] ?? []), ...own])];
  }

  /** Whether this edition's key source can add and remove keys (else key writes answer 405). */
  keysWritable(): boolean {
    return !!this.keySource.add && !!this.keySource.remove;
  }

  async listKeysMasked(): Promise<MaskedKey[]> {
    const real = await this.keySource.listMasked();
    const implicit: MaskedKey[] = this.implicitKeys.map((k) => ({ id: k.id, providerId: k.providerId, label: k.label, masked: '', fields: k.fields, implicit: true }));
    return [...real, ...implicit];
  }

  async addKey(input: AddKeyInput & { validate?: boolean }): Promise<{ key: MaskedKey; validation?: KeyValidation }> {
    const p = this.providers.get(input.providerId);
    if (!p) throw new GatewayError(`unknown provider ${input.providerId}`, 404);
    if (!this.keySource.add) throw new GatewayError('keys are managed externally in this edition', 405);
    const problems = Object.values(fieldProblems(p, input.fields));
    if (problems.length) throw new GatewayError(`${p.displayName}: ${problems.join('; ')}`, 400);
    if (!input.secret && p.auth.type !== 'none' && !p.auth.optional) throw new GatewayError(`${p.id} requires an API key`, 400);
    if (input.baseUrl && !/^https?:\/\//.test(input.baseUrl)) throw new GatewayError('baseUrl must be http(s)', 400);
    const key = await this.keySource.add(input);
    await this.reloadKeys();
    let validation: KeyValidation | undefined;
    if (input.validate !== false) validation = await this.testKey(key.id);
    else await this.discoverKey(key.id);
    return { key: { ...key, lastValidation: validation ?? key.lastValidation }, validation };
  }

  async removeKey(id: string): Promise<boolean> {
    if (!this.keySource.remove) throw new GatewayError('keys are managed externally in this edition', 405);
    const removed = this.keys.find((k) => k.id === id);
    const ok = await this.keySource.remove(id);
    if (removed) this.availability.forget(removed.providerId, id);
    await this.reloadKeys();
    await this.models.forget(id);
    return ok;
  }

  /** Validates a key live (models list) and returns discovered quota. Never logs the secret. */
  async testKey(id: string): Promise<KeyValidation> {
    const key = this.allKeys().find((k) => k.id === id);
    if (!key) throw new GatewayError('key not found', 404);
    const p = this.providers.get(key.providerId)!;
    const protocol = this.protocols.for(p);
    const checkedAt = this.clock();
    let v: KeyValidation;
    if (!protocol.supported) {
      v = { ok: false, checkedAt, message: `${p.apiStyle} is not yet supported by suprov` };
    } else {
      const outcome = await this.models.discover(p, key);
      v = outcome.ok ? this.validated(p, key, outcome.result, checkedAt) : this.rejected(p, key, outcome.error, checkedAt);
      if (v.ok && this.hasProbe(p)) {
        try {
          await this.probe({ provider: p, key });
        } catch {
          /* quota is best effort */
        }
      }
      v.quota = this.capacity.keyHeadroom(p, key);
      // A validated key clears a circuit or a refused credential; a refusal opens auth-failed.
      if (v.ok) this.availability.probed(p.id, key.id, true);
      else if (v.status === 401) this.availability.observe(p.id, key.id, { kind: 'auth-failed', source: 'probe', reason: `key test: ${v.message}`.slice(0, 200) });
    }
    if (!key.implicit) await this.keySource.setValidation?.(id, v);
    return v;
  }

  private validated(p: ProviderSpec, key: ProviderKey, r: ListModelsResult, checkedAt: number): KeyValidation {
    this.capacity.observeHeaders(p, key, '*', r.headers);
    const offered = this.models.ids(p, key).length;
    const status = this.models.status(p, key);
    const VALIDATED: Array<{ when: boolean; message: () => string; found: () => number }> = [
      { when: status.state === 'needs-models', message: () => `credential accepted; ${status.hint}`, found: () => 0 },
      { when: this.configuredModels(p, key).length > 0 && r.listed, message: () => `valid (${offered} configured model ids; listing has ${r.models.length})`, found: () => offered },
      { when: r.listed, message: () => `valid (${r.models.length} models discovered)`, found: () => r.models.length },
      { when: true, message: () => `credential accepted; this API has no model listing (${offered} configured model ids)`, found: () => offered },
    ];
    const v = VALIDATED.find((x) => x.when)!;
    const d = diagnoseSuccess(p, v.found(), status.state === 'needs-models');
    return { ok: true, checkedAt, status: r.status, message: v.message(), modelsFound: v.found(), stage: d.stage, hint: d.hint };
  }

  /** Failure kind → what a failed key test means and teaches capacity (data, not branches). */
  private readonly REJECTED: Partial<Record<string, { ok: boolean; message: (e: UpstreamError) => string; learn?: (p: ProviderSpec, key: ProviderKey) => void }>> = {
    // An API without any reachable listing endpoint cannot verify the key; auth failures are still conclusive.
    not_supported: { ok: true, message: () => 'models endpoint unavailable; key stored but not verified' },
    quota: { ok: false, message: (e) => `credits depleted: ${e.message}`, learn: (p, key) => this.capacity.recordCreditsDepleted(p, key) },
  };

  private rejected(p: ProviderSpec, key: ProviderKey, e: UpstreamError, checkedAt: number): KeyValidation {
    const r = this.REJECTED[e.kind];
    r?.learn?.(p, key);
    const d = diagnoseFailure(p, e);
    // A 404 is "no listing" only when it is not about the project or account behind the key (e.g. Vertex, wrong project id).
    const ok = (r?.ok ?? false) && d.stage === 'listing';
    return { ok, checkedAt, status: e.status, message: r?.message(e) ?? e.message, stage: d.stage, hint: d.hint };
  }

  // ───────────────────────────── discovery ─────────────────────────────

  /** Runs model discovery for one key (off the request path). */
  async discoverKey(id: string): Promise<KeyDiscoveryStatus> {
    const key = this.allKeys().find((k) => k.id === id);
    if (!key) throw new GatewayError('key not found', 404);
    const p = this.providers.get(key.providerId)!;
    if (this.protocols.for(p).supported) await this.models.discover(p, key);
    return this.models.status(p, key);
  }

  /** Probes default local runtime ports (short timeouts) and registers implicit keys for those found. */
  async discoverLocal(): Promise<LocalRuntime[]> {
    const host = this.opts.localHost ?? '127.0.0.1';
    const locals = [...this.providers.values()].filter((p) => p.local);
    const seenPorts = new Set<number>();
    const found: LocalRuntime[] = [];
    const results = await Promise.all(
      locals.map(async (p) => {
        if (this.keys.some((k) => k.providerId === p.id)) return undefined; // user configured it explicitly
        const baseUrl = p.baseUrl.replace(/\/\/(localhost|127\.0\.0\.1)(:\d+)?/, `//${host}:${p.local!.defaultPort}`);
        const key: ProviderKey = { id: `${IMPLICIT_PREFIX}${p.id}`, providerId: p.id, label: 'auto-discovered', fields: {}, implicit: true, baseUrl };
        try {
          const r = await this.protocols.for(p).listModels({ provider: p, key, fetch: this.fetchImpl, timeoutMs: 800 });
          return { p, key, listing: r, models: r.models };
        } catch {
          return undefined;
        }
      }),
    );
    this.implicitKeys = [];
    for (const r of results) {
      if (!r || seenPorts.has(r.p.local!.defaultPort)) continue;
      seenPorts.add(r.p.local!.defaultPort);
      this.implicitKeys.push(r.key);
      await this.models.record(r.p, r.key, r.listing);
      found.push({ providerId: r.p.id, baseUrl: r.key.baseUrl!, models: r.models });
    }
    this.localRuntimes.splice(0, this.localRuntimes.length, ...found);
    if (found.length) this.logger.info('local runtimes discovered', { runtimes: found.map((f) => `${f.providerId}(${f.models.length})`) });
    return found;
  }

  /** Re-discovers the models of every key (start-up and on demand; the periodic timer does the same). */
  async refreshDiscoveredModels(): Promise<void> {
    await this.models.refreshAll(this.keys);
  }

  // ───────────────────────────── capacity polling ─────────────────────────────

  /** Background probes by probe type (credits API, workflow queue). Absent types fall back to the micro-probe. */
  private readonly probes: Record<string, { ready: (p: ProviderSpec) => boolean; run: (t: PollTarget) => Promise<void> }> = {
    'credits-api': {
      ready: (p) => !!p.probe.endpoint && !!getProbeParser(p.probe.parser),
      run: async ({ provider: p, key }) => {
        const url = await this.probeUrl(p, key);
        const { res } = await this.protocols.for(p).parts.transport.send('probe', { provider: p, key, model: '', fetch: this.fetchImpl, timeoutMs: 8_000 }, { absoluteUrl: url });
        const snap = getProbeParser(p.probe.parser)!(await res.json(), this.clock());
        this.capacity.applyCredits(p, key, snap);
        this.capacity.observeHeaders(p, key, '*', res.headers);
        this.availability.observe(p.id, key.id, creditsEvent(snap));
      },
    },
    // One token to a cheap model: some providers (Groq, Cerebras) send rate-limit headers on completions only.
    chat: {
      ready: (p) => !!p.probe.model,
      run: async ({ provider: p, key }) => {
        const model = this.models.ids(p, key).find((id) => hintMatches(p.probe.model!, id) && this.protocols.gates.allows(p.id, id)) ?? (/[*?]/.test(p.probe.model!) ? undefined : p.probe.model!);
        if (!model) throw new Error(`no discovered model matches probe model ${p.probe.model}`);
        const r = await this.protocols.for(p).chat({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }, { provider: p, key, model, fetch: this.fetchImpl, timeoutMs: 15_000 });
        this.capacity.observeHeaders(p, key, p.limitScope === 'model' ? model : '*', r.headers);
        this.capacity.recordAttempt(p, key, model);
        // A completion went through: quota states (exhausted, suspended) are over too.
        this.availability.observe(p.id, key.id, { kind: 'success', source: 'probe' });
      },
    },
    queue: {
      ready: () => true,
      run: async ({ provider: p, key }) => {
        const { body } = await this.protocols.for(p).parts.transport.json('queue', { provider: p, key, model: '', fetch: this.fetchImpl, timeoutMs: 5_000 });
        this.capacity.applyCredits(p, key, new ComfyQueueSignalReader().fromProbe(body, p.limits.concurrency ?? 1));
      },
    },
  };

  /** The probe endpoint with `{field}` placeholders filled from the key, or from the probe's `lookup` GET (cached on the key). */
  private async probeUrl(p: ProviderSpec, key: ProviderKey): Promise<string> {
    const fields = { ...(key.fields ?? {}) };
    const lk = p.probe.lookup;
    if (lk && !fields[lk.field]) {
      const cached = this.lookups.get(key.id);
      if (cached) fields[lk.field] = cached;
      else {
        const { body } = await this.protocols.for(p).parts.transport.json('probe', { provider: p, key, model: '', fetch: this.fetchImpl, timeoutMs: 8_000 }, { absoluteUrl: lk.endpoint });
        const v = lk.path.split('.').reduce<unknown>((o, seg) => (o as Record<string, unknown> | undefined)?.[seg], body);
        if (typeof v !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(v)) throw new Error(`probe lookup ${lk.field} not found`);
        this.lookups.set(key.id, v);
        fields[lk.field] = v;
      }
    }
    return p.probe.endpoint!.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, n: string) => encodeURIComponent(fields[n] ?? ''));
  }

  private readonly lookups = new Map<string, string>();

  private hasProbe(p: ProviderSpec): boolean {
    return !!this.probes[p.probe.type]?.ready(p);
  }

  /** Keys in a state a models listing can clear (circuit open, refused credential) get a recovery probe. */
  private needsRecoveryProbe(t: PollTarget): boolean {
    const s = this.availability.get(t.provider.id, t.key.id).state;
    return !t.key.implicit && (s === 'failing' || s === 'auth-failed') && this.protocols.for(t.provider).supported;
  }

  private pollable(t: PollTarget): boolean {
    if (this.hasProbe(t.provider)) return t.provider.probe.type === 'queue' || !t.key.implicit;
    if (t.key.implicit) return false;
    if (this.needsRecoveryProbe(t)) return true;
    return this.config.poller.microProbe && (t.provider.probe.type === 'headers' || t.provider.probe.type === 'models-list');
  }

  /**
   * One background probe (never on the request path): the provider's probe type when available, else a models-list
   * micro-probe (opt-in, or as the recovery probe of a failing key). The outcome feeds the availability state machine.
   */
  async probe(t: PollTarget): Promise<void> {
    try {
      await this.runProbe(t);
      this.availability.probed(t.provider.id, t.key.id, true);
    } catch (err) {
      // An upstream answer (429 with a reset, 402, 401 …) is evidence for its own transition; anything else extends the backoff.
      // A credits endpoint may need permissions inference does not (fal's billing:read): its refusals say nothing about the key.
      const inference = t.provider.probe.type !== 'credits-api';
      const ev = inference && err instanceof UpstreamError ? availabilityEvent(err, this.clock(), t.provider.limitScope) : undefined;
      if (ev) this.availability.observe(t.provider.id, t.key.id, { ...ev, source: 'probe' } as AvailabilityEvent);
      this.availability.probed(t.provider.id, t.key.id, false, ((err as Error)?.message ?? String(err)).slice(0, 160));
      throw err;
    }
  }

  private async runProbe(t: PollTarget): Promise<void> {
    const probe = this.probes[t.provider.probe.type];
    if (probe?.ready(t.provider)) return probe.run(t);
    if (this.config.poller.microProbe || this.needsRecoveryProbe(t)) {
      const r = await this.protocols.for(t.provider).listModels({ provider: t.provider, key: t.key, fetch: this.fetchImpl, timeoutMs: 8_000 });
      this.capacity.observeHeaders(t.provider, t.key, '*', r.headers);
    }
  }

  // ───────────────────────────── views ─────────────────────────────

  providerViews(): ProviderView[] {
    const out: ProviderView[] = [];
    for (const p of this.providers.values()) {
      const keys = this.allKeys().filter((k) => k.providerId === p.id);
      const s = this.settings[p.id] ?? {};
      out.push({
        id: p.id,
        displayName: p.displayName,
        apiStyle: p.apiStyle,
        freeTier: p.freeTier,
        status: p.status,
        local: isLocalProvider(p),
        supported: this.protocols.for(p).supported,
        operations: this.protocols.for(p).operations(),
        enabled: s.enabled !== false,
        priority: s.priority ?? p.defaultPriority ?? 0,
        configured: keys.length > 0,
        policy: p.policy,
        limits: p.limits,
        signupUrl: p.signupUrl,
        keysUrl: p.keysUrl,
        authFields: (p.auth.extraFields ?? []).map(fieldView),
        family: p.family,
        keyOptional: p.auth.type === 'none' || !!p.auth.optional,
        discovery: this.protocols.for(p).discovery,
        listing: p.listing,
        modelCount: Math.max(0, ...keys.map((k) => this.router.modelsFor(p, k).length)),
        modelDiscovery: keys.map((k) => this.models.status(p, k)),
        modelGate: this.modelGate(p.id),
        health: this.health.snapshot(p.id),
        capacity: keys.map((k) => this.capacity.keyHeadroom(p, k)),
      });
    }
    return out;
  }

  /** Every model a provider's keys offer (capabilities, context, free, price, cooling down); undefined for an unknown provider. */
  offeredModels(providerId: string): OfferedModel[] | undefined {
    const p = this.providers.get(providerId);
    if (!p) return undefined;
    return offeredModels({
      provider: p,
      keys: this.allKeys().filter((k) => k.providerId === p.id),
      modelsFor: (sp, k) => this.router.modelsFor(sp, k),
      cooldown: (pid, kid, m) => this.health.unavailable(pid, kid, m),
      gated: (m) => this.protocols.gates.allows(p.id, m),
    });
  }

  /** Per provider × key availability, credits, windows and probes, with the free/paid fleet summary. */
  availabilityReport(): AvailabilityReport {
    return availabilityReport({
      providers: () => this.providers,
      keys: () => this.allKeys(),
      enabled: (p) => this.settings[p.id]?.enabled !== false,
      capacity: this.capacity,
      availability: this.availability,
      freeUse: this.freeUse,
      nextPoll: (provider, key) => (this.pollable({ provider, key }) ? this.poller.nextDue({ provider, key }) : undefined),
      clock: this.clock,
    });
  }

  capacitySnapshot(): CapacityState[] {
    const out: CapacityState[] = [];
    for (const key of this.allKeys()) {
      const p = this.providers.get(key.providerId);
      if (!p) continue;
      const models = p.limitScope === 'model' ? this.router.modelsFor(p, key).map((m) => m.id) : ['*'];
      for (const m of models) out.push(this.capacity.state(p, key, m));
    }
    return out;
  }
}

/**
 * A credits snapshot as an availability event. A key is depleted only when every allowance it can spend is used up:
 * a free tier spends its free-request allowance (a $0 balance is normal there), a paid key spends credits, and a key
 * reporting both is usable while either remains. Unknown allowances never deplete.
 */
export function creditsEvent(snap: CreditsSnapshot): AvailabilityEvent {
  const allowances = [snap.remainingRequests, snap.isFreeTier ? undefined : snap.remainingCredits].filter((v): v is number => v !== undefined);
  const depleted = allowances.length > 0 && allowances.every((v) => v <= 0);
  return depleted
    ? { kind: 'credits-depleted', until: snap.resetAt, source: 'credits-api', reason: `credits API reports ${snap.remainingRequests ?? snap.remainingCredits} left` }
    : { kind: 'credits-available', source: 'credits-api' };
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}
