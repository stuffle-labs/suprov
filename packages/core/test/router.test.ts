import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, isFreeModel, loadCatalogue, PricingEngine, ProviderSpec, RouterError, UpstreamError } from '../src/index.js';
import { chat, embed, fakeUpstream, json, LISTING_PATH, makeGateway, okBehavior, spec, type FakeUpstream, type TestGateway } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(defs: Array<{ id: string; up: FakeUpstream; extra?: Parameters<typeof spec>[0] }>, config: Record<string, unknown> = {}): Promise<TestGateway> {
  const providers = defs.map((d) => spec({ ...d.extra, id: d.id, baseUrl: `${d.up.url}/v1` }));
  // Measured latency would otherwise make scores depend on test order; neutralise it unless a test opts in.
  const t = await makeGateway({ providers, config: { routing: { weights: { latency: 0 } }, ...config } });
  cleanups.push(t.cleanup);
  for (const d of defs) {
    // Each fake upstream lists the test's models; adding a key discovers them.
    d.up.setModels((d.extra?.models ?? [{ id: 'm' }]).map((m) => m.id));
    const local = d.extra?.freeTier === 'self-host';
    await t.gw.addKey({ providerId: d.id, secret: local ? undefined : `sk-test-${d.id}-0000000000`, validate: local });
  }
  return t;
}

async function upstream(b = okBehavior()) {
  const u = await fakeUpstream(b);
  cleanups.push(u.close);
  return u;
}

const msg = (model = 'auto', extra: Record<string, unknown> = {}) => ({ model, messages: [{ role: 'user' as const, content: 'hello there' }], ...extra });

describe('router: headroom pre-emption', () => {
  it('never calls a provider whose predicted capacity is exhausted', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'alpha', up: a, extra: { id: 'alpha', limits: { rpd: 5 } } },
      { id: 'beta', up: b, extra: { id: 'beta', limits: { rpd: 1000 } } },
    ], { routing: { weights: { headroom: 0, latency: 0, errorRate: 0, cost: 0, quality: 0, local: 0, priority: 5 } } });
    await gw.setProviderSettings('alpha', { priority: 10 }); // alpha would win on score…
    const alpha = gw.getProvider('alpha')!;
    const key = gw.allKeys().find((k) => k.providerId === 'alpha')!;
    for (let i = 0; i < 5; i++) gw.capacity.recordAttempt(alpha, key, 'm'); // …but its daily quota is used up

    for (let i = 0; i < 3; i++) {
      const o = await chat(gw, msg());
      expect(o.candidate.provider.id).toBe('beta');
      expect(o.attempts).toHaveLength(1);
      expect(o.predictionMisses).toBe(0);
    }
    expect(a.chatCalls()).toHaveLength(0);
    expect(b.chatCalls()).toHaveLength(3);
    expect(gw.router.metrics.predictionMisses).toBe(0);
  });

  it('stops routing to a provider after its local ledger reaches the published limit', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'alpha', up: a, extra: { id: 'alpha', limits: { rpm: 2 } } },
      { id: 'beta', up: b, extra: { id: 'beta', freeTier: 'trial' } },
    ]);
    const used: string[] = [];
    for (let i = 0; i < 4; i++) used.push((await chat(gw, msg())).candidate.provider.id);
    expect(used).toEqual(['alpha', 'alpha', 'beta', 'beta']);
    expect(a.chatCalls()).toHaveLength(2);
  });

  it('returns 503 no_capacity with a retry time when every candidate is exhausted', async () => {
    const a = await upstream();
    const { gw } = await setup([{ id: 'alpha', up: a, extra: { id: 'alpha', limits: { rpm: 1 } } }]);
    await chat(gw, msg());
    const err = await chat(gw, msg()).catch((e) => e);
    expect(err).toBeInstanceOf(RouterError);
    expect(err.status).toBe(503);
    expect(err.code).toBe('no_capacity');
    expect(err.details.retryAt).toBeGreaterThan(Date.now());
    expect(a.chatCalls()).toHaveLength(1);
  });
});

describe('router: safety-net fallback', () => {
  it('falls back on 429, records a prediction miss and learns exhaustion', async () => {
    const a = await upstream((call, res) => {
      if (call.path.endsWith('/chat/completions')) return json(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '30' });
      return okBehavior()(call, res);
    });
    const b = await upstream();
    const { gw, store } = await setup([
      { id: 'alpha', up: a },
      { id: 'beta', up: b, extra: { id: 'beta', freeTier: 'trial' } },
    ]);
    const o = await chat(gw, msg());
    expect(o.candidate.provider.id).toBe('beta');
    expect(o.attempts.map((x) => [x.provider, x.ok, x.status])).toEqual([
      ['alpha', false, 429],
      ['beta', true, undefined],
    ]);
    expect(o.predictionMisses).toBe(1);
    expect(gw.router.metrics.predictionMisses).toBe(1);
    // The 429 taught the engine: alpha is now skipped without being called.
    await chat(gw, msg());
    expect(a.chatCalls()).toHaveLength(1);
    const st = gw.capacitySnapshot().find((c) => c.providerId === 'alpha')!;
    expect(st.exhaustedUntil).toBeGreaterThan(Date.now() + 25_000);
    void store;
  });

  it('falls back on 5xx and network errors, up to maxAttempts', async () => {
    const a = await upstream((call, res) => json(res, 503, { error: { message: 'overloaded' } }));
    const b = await upstream();
    b.setBehavior((call, res) => {
      res.destroy();
    });
    const c = await upstream();
    const { gw } = await setup(
      [
        { id: 'alpha', up: a, extra: { id: 'alpha', models: [{ id: 'm', qualityTier: 3 }] } },
        { id: 'beta', up: b, extra: { id: 'beta', models: [{ id: 'm', qualityTier: 2 }] } },
        { id: 'gamma', up: c, extra: { id: 'gamma', models: [{ id: 'm', qualityTier: 1 }] } },
      ],
      { routing: { maxAttempts: 3 } },
    );
    const o = await chat(gw, msg());
    expect(o.candidate.provider.id).toBe('gamma');
    expect(o.attempts.map((x) => x.kind ?? 'ok')).toEqual(['server', 'network', 'ok']);
    expect(o.predictionMisses).toBe(2);
  });

  it('does not retry client errors (400)', async () => {
    const a = await upstream((call, res) => json(res, 400, { error: { message: 'bad schema' } }));
    const b = await upstream();
    const { gw } = await setup([
      { id: 'alpha', up: a, extra: { id: 'alpha', models: [{ id: 'm', qualityTier: 3 }] } },
      { id: 'beta', up: b, extra: { id: 'beta', models: [{ id: 'm', qualityTier: 1 }] } },
    ]);
    const err = await chat(gw, msg()).catch((e) => e);
    expect(err.status).toBe(400);
    expect(b.chatCalls()).toHaveLength(0);
  });

  it('caps attempts at maxAttempts', async () => {
    const fail = (call: any, res: any) => json(res, 500, { error: { message: 'boom' } });
    const ups = await Promise.all([upstream(fail), upstream(fail), upstream(fail)]);
    const { gw } = await setup(ups.map((up, i) => ({ id: `p${i}`, up })), { routing: { maxAttempts: 2 } });
    const err = await chat(gw, msg()).catch((e) => e);
    expect(err.code).toBe('upstream_failed');
    expect(err.details.attempts).toHaveLength(2);
    expect(ups.reduce((n, u) => n + u.chatCalls().length, 0)).toBe(2);
  });
});

describe('router: filtering, scoring and virtual models', () => {
  it('filters by tools and vision capability', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'plain', up: a, extra: { id: 'plain', models: [{ id: 'm', capabilities: { chat: true }, qualityTier: 3 }] } },
      { id: 'smart', up: b, extra: { id: 'smart', models: [{ id: 'v', capabilities: { chat: true, tools: true, vision: true }, qualityTier: 1 }] } },
    ]);
    const tools = [{ type: 'function' as const, function: { name: 'f', parameters: { type: 'object' } } }];
    expect((await chat(gw, msg('auto', { tools }))).candidate.provider.id).toBe('smart');
    const vision = { model: 'auto', messages: [{ role: 'user' as const, content: [{ type: 'text', text: 'what' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }] };
    expect((await chat(gw, vision)).candidate.provider.id).toBe('smart');
    expect((await chat(gw, msg())).candidate.provider.id).toBe('plain');
  });

  it('filters by context window', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'small', up: a, extra: { id: 'small', models: [{ id: 'm', contextWindow: 2000, qualityTier: 3 }] } },
      { id: 'large', up: b, extra: { id: 'large', models: [{ id: 'm', contextWindow: 128000, qualityTier: 1 }] } },
    ]);
    const long = { model: 'auto', messages: [{ role: 'user' as const, content: 'x'.repeat(20000) }] };
    expect((await chat(gw, long)).candidate.provider.id).toBe('large');
  });

  it('no-train privacy excludes trainsOnFreeData true/unknown; local-only keeps only local', async () => {
    const a = await upstream();
    const b = await upstream();
    const c = await upstream();
    const d = await upstream();
    const { gw } = await setup([
      { id: 'trains', up: a, extra: { id: 'trains', policy: { trainsOnFreeData: true }, models: [{ id: 'm', qualityTier: 3 }] } },
      { id: 'unknown', up: b, extra: { id: 'unknown', policy: { trainsOnFreeData: 'unknown' }, models: [{ id: 'm', qualityTier: 3 }] } },
      { id: 'private', up: c, extra: { id: 'private', policy: { trainsOnFreeData: false }, models: [{ id: 'm', qualityTier: 1 }] } },
      { id: 'mybox', up: d, extra: { id: 'mybox', freeTier: 'self-host', auth: { type: 'none' }, models: [{ id: 'm', qualityTier: 1 }] } },
    ]);
    const plan = gw.router.plan('auto', { op: 'chat', tags: ['text-out'], estTokens: 100, promptTokens: 10 }, { privacy: 'no-train' });
    expect(plan.candidates.map((x) => x.provider.id).sort()).toEqual(['mybox', 'private']);
    const local = gw.router.plan('auto', { op: 'chat', tags: ['text-out'], estTokens: 100, promptTokens: 10 }, { privacy: 'local-only' });
    expect(local.candidates.map((x) => x.provider.id)).toEqual(['mybox']);
    const priv = await chat(gw, msg('auto:private'));
    expect(['private', 'mybox']).toContain(priv.candidate.provider.id);
  });

  it('auto:free excludes trial/paid; auto:reasoning requires reasoning; explicit ids pin', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'trial', up: a, extra: { id: 'trial', freeTier: 'trial', models: [{ id: 'r1', capabilities: { chat: true, reasoning: true }, qualityTier: 3 }] } },
      { id: 'daily', up: b, extra: { id: 'daily', freeTier: 'daily', models: [{ id: 'small', capabilities: { chat: true }, qualityTier: 1 }] } },
    ]);
    expect((await chat(gw, msg('auto:free'))).candidate.provider.id).toBe('daily');
    expect((await chat(gw, msg('auto:reasoning'))).candidate.model.id).toBe('r1');
    const pinned = await chat(gw, msg('trial/r1'));
    expect(pinned.candidate.provider.id).toBe('trial');
    expect(a.chatCalls().at(-1)!.body.model).toBe('r1');
    const missing = await chat(gw, msg('daily/nope')).catch((e) => e);
    expect(missing.status).toBe(404);
  });

  it('free tiers outrank trial credit, user priority and disable flags apply', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'trial', up: a, extra: { id: 'trial', freeTier: 'trial' } },
      { id: 'daily', up: b, extra: { id: 'daily', freeTier: 'daily' } },
    ]);
    expect((await chat(gw, msg())).candidate.provider.id).toBe('daily');
    await gw.setProviderSettings('daily', { enabled: false });
    expect((await chat(gw, msg())).candidate.provider.id).toBe('trial');
    expect(b.chatCalls()).toHaveLength(1);
  });

  it('aliases map well-known model names onto virtual classes', async () => {
    const a = await upstream();
    const { gw } = await setup([{ id: 'alpha', up: a, extra: { id: 'alpha', models: [{ id: 'tiny', qualityTier: 1 }, { id: 'huge', qualityTier: 3 }] } }]);
    expect((await chat(gw, msg('gpt-4o-mini'))).candidate.model.id).toBe('tiny');
    expect((await chat(gw, msg('gpt-4o'))).candidate.model.id).toBe('huge');
    await gw.setPolicy({ aliases: { 'my-model': 'alpha/huge' } });
    expect((await chat(gw, msg('my-model'))).candidate.model.id).toBe('huge');
  });

  it('session affinity keeps a conversation on the same target', async () => {
    const a = await upstream();
    const b = await upstream();
    const { gw } = await setup([
      { id: 'alpha', up: a, extra: { id: 'alpha', models: [{ id: 'm', qualityTier: 3 }] } },
      { id: 'beta', up: b, extra: { id: 'beta', models: [{ id: 'm', qualityTier: 2 }] } },
    ]);
    // First request in session s1 is pinned to beta explicitly; later auto requests stick to it.
    expect((await chat(gw, msg('beta/m'), { sessionId: 's1' })).candidate.provider.id).toBe('beta');
    expect((await chat(gw, msg(), { sessionId: 's1' })).candidate.provider.id).toBe('beta');
    expect((await chat(gw, msg(), { sessionId: 's2' })).candidate.provider.id).toBe('alpha');
  });

  it('embeddings route only to embedding models', async () => {
    const a = await upstream();
    const { gw } = await setup([{ id: 'alpha', up: a, extra: { id: 'alpha', models: [{ id: 'chat', qualityTier: 3 }, { id: 'emb', capabilities: { embeddings: true } }] } }]);
    const o = await embed(gw, { model: 'auto:embed', input: ['a', 'b'] });
    expect(o.candidate.model.id).toBe('emb');
    expect((o.result.body as any).data).toHaveLength(2);
    expect((await embed(gw, { model: 'text-embedding-3-small', input: 'x' })).candidate.model.id).toBe('emb');
  });

  it('never routes to unsupported api styles (native stubs)', async () => {
    const a = await upstream();
    const { gw } = await setup([{ id: 'aws', up: a, extra: { id: 'aws', apiStyle: 'native' } }]);
    const err = await chat(gw, msg()).catch((e) => e);
    expect(err.code).toBe('no_eligible_provider');
    expect(err.details.rejected[0].reason).toMatch(/not yet supported/);
    expect(a.calls).toHaveLength(0);
  });
});

describe('router: paid models on free-tier providers (one isFreeModel predicate)', () => {
  /** The shipped OpenRouter entry, served by a fake upstream whose listing prices gpt-4o and not the :free model. */
  async function openrouter(config: Record<string, unknown> = {}) {
    const up = await upstream((call, res) => {
      if (LISTING_PATH.test(call.path)) {
        return json(res, 200, { data: [{ id: 'openai/gpt-4o', pricing: { prompt: '0.0000025', completion: '0.00001' } }, { id: 'meta/llama-3:free', pricing: { prompt: '0', completion: '0' } }] });
      }
      return okBehavior()(call, res);
    });
    const shipped = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('openrouter')!;
    const providers = [ProviderSpec.parse({ ...shipped, baseUrl: `${up.url}/v1`, policy: { ...shipped.policy, commercialUseAllowedOnFree: true } })];
    const t = await makeGateway({ providers, config: { routing: { weights: { latency: 0 } }, ...config } });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'openrouter', secret: 'sk-or-test-0000000000' });
    return { gw: t.gw, p: providers[0] };
  }

  it('openai/gpt-4o is paid (priced > 0) while …:free is free', async () => {
    const { gw, p } = await openrouter();
    const paid = gw.models.describe(p, 'openai/gpt-4o');
    const free = gw.models.describe(p, 'meta/llama-3:free');
    expect(isFreeModel(p, paid)).toBe(false);
    expect(isFreeModel(p, free)).toBe(true);
    const q = new PricingEngine().quote(p, paid, { inputTokens: 1_000_000, outputTokens: 0 });
    expect(q.usd).toBeCloseTo(2.5);
    expect(new PricingEngine().quote(p, free, { inputTokens: 1_000_000, outputTokens: 0 }).usd).toBe(0);
  });

  it('allowPaid=false and auto:free route only to the :free model', async () => {
    const { gw } = await openrouter({ routing: { allowPaid: false, weights: { latency: 0 } } });
    for (const model of ['auto', 'auto:free']) {
      const plan = gw.router.plan(model, { op: 'chat', tags: ['text-in', 'text-out'], estTokens: 10, promptTokens: 5 });
      expect(plan.candidates.map((c) => c.model.id)).toEqual(['meta/llama-3:free']);
      expect(plan.rejected).toContainEqual(expect.objectContaining({ target: 'openrouter/openai/gpt-4o', reason: expect.stringMatching(/paid|free models only/) }));
    }
  });

  it('an aggregator without a price for an unhinted model treats it as paid (unpriced), never free', async () => {
    const { gw, p } = await openrouter();
    const m = { ...gw.models.describe(p, 'openai/gpt-4o'), pricing: undefined };
    expect(isFreeModel(p, m)).toBe(false);
    expect(new PricingEngine().quote(p, m, { inputTokens: 1, outputTokens: 1 }).priced).toBe(false);
  });
});

describe('router: 404 model/deployment-not-found memory', () => {
  const notFound = (dead: string) => (call: Parameters<ReturnType<typeof okBehavior>>[0], res: Parameters<ReturnType<typeof okBehavior>>[1]) =>
    call.path.endsWith('/chat/completions') && call.body.model === dead
      ? json(res, 404, { error: { code: 'DeploymentNotFound', message: 'The API deployment for this resource does not exist.' } })
      : okBehavior([dead])(call, res);

  it('takes a 404ing (provider, key, model) out of routing for the cooldown; rediscovery clears it', async () => {
    const a = await upstream(notFound('m'));
    const b = await upstream();
    const { gw } = await setup([
      { id: 'alpha', up: a },
      { id: 'beta', up: b },
    ]);
    await gw.setProviderSettings('alpha', { priority: 10 });
    const first = await chat(gw, msg());
    expect(first.attempts.map((x) => [x.provider, x.ok])).toEqual([['alpha', false], ['beta', true]]);
    for (let i = 0; i < 3; i++) expect((await chat(gw, msg())).attempts.map((x) => x.provider)).toEqual(['beta']);
    expect(a.chatCalls()).toHaveLength(1);

    const plan = gw.router.plan('alpha/m', { op: 'chat', tags: [], estTokens: 10, promptTokens: 10 });
    expect(plan.candidates).toEqual([]);
    expect(plan.rejected[0].reason).toMatch(/cooling down: model\/deployment not found upstream \(404\)/);
    expect(plan.rejected[0].retryAt).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(gw.providerViews().find((v) => v.id === 'alpha')!.health.unavailable).toHaveLength(1);

    await gw.discoverKey(gw.allKeys().find((k) => k.providerId === 'alpha')!.id);
    expect(gw.health.unavailableFor('alpha')).toEqual([]);
    await chat(gw, msg());
    expect(a.chatCalls()).toHaveLength(2);
  });

  it('notFoundCooldownSec: 0 disables the memory, and a success clears a cooldown', async () => {
    const a = await upstream(notFound('m'));
    const b = await upstream();
    const { gw } = await setup([{ id: 'alpha', up: a }, { id: 'beta', up: b }], { routing: { weights: { latency: 0 }, notFoundCooldownSec: 0 } });
    await gw.setProviderSettings('alpha', { priority: 10 });
    await chat(gw, msg());
    await chat(gw, msg());
    expect(a.chatCalls()).toHaveLength(2);

    const key = gw.allKeys().find((k) => k.providerId === 'beta')!;
    const e = new UpstreamError('upstream 404: gone', 'not_supported', 404);
    expect(gw.health.learn('beta', key.id, 'm', e, { notFoundCooldownSec: 60 })).toBeDefined();
    expect(gw.health.learn('beta', key.id, 'm', new UpstreamError('no codec', 'not_supported', 501), { notFoundCooldownSec: 60 })).toBeUndefined();
    gw.health.recordSuccess('beta', 'm', 5, key.id);
    expect(gw.health.unavailable('beta', key.id, 'm')).toBeUndefined();
  });
});

describe('router: depleted credits', () => {
  it('a 402 / "credits depleted" answer is quota: the key leaves routing and shows "credits depleted"', async () => {
    const a = await upstream((call, res) =>
      call.path.endsWith('/chat/completions') ? json(res, 429, { error: { code: 429, message: 'Your prepayment credits are depleted. Please go to AI Studio to manage your billing.', status: 'RESOURCE_EXHAUSTED' } }) : okBehavior()(call, res),
    );
    const b = await upstream();
    const { gw } = await setup([{ id: 'alpha', up: a }, { id: 'beta', up: b }]);
    await gw.setProviderSettings('alpha', { priority: 10 });
    const first = await chat(gw, msg());
    expect(first.attempts[0]).toMatchObject({ provider: 'alpha', ok: false, kind: 'quota' });
    expect((await chat(gw, msg())).attempts.map((x) => x.provider)).toEqual(['beta']);
    expect(a.chatCalls()).toHaveLength(1);
    const cap = gw.providerViews().find((v) => v.id === 'alpha')!.capacity[0];
    expect(cap.bindingConstraint).toBe('credits depleted');
    const plan = gw.router.plan('alpha/m', { op: 'chat', tags: [], estTokens: 10, promptTokens: 10 });
    expect(plan.rejected[0].reason).toBe('capacity: credits depleted');
  });
});
