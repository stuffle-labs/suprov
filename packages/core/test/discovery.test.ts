import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { builtinProvidersDir, CapacityEngine, describeModel, hintMatches, LISTING_SHAPES, loadCatalogue } from '../src/index.js';
import { chat, completion, fakeUpstream, json, listingBody, makeGateway, okBehavior, spec, type FakeUpstream } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function upstream(models: string[]): Promise<FakeUpstream> {
  const u = await fakeUpstream(okBehavior(models));
  cleanups.push(u.close);
  return u;
}

const ids = (gw: Awaited<ReturnType<typeof makeGateway>>['gw'], providerId: string) => {
  const p = gw.getProvider(providerId)!;
  const key = gw.allKeys().find((k) => k.providerId === providerId)!;
  return gw.router.modelsFor(p, key).map((m) => m.id);
};

describe('live model discovery', () => {
  it('a provider offers no models before discovery, and none without a key', async () => {
    const u = await upstream(['chat-a']);
    u.setBehavior((call, res) => json(res, 500, { error: { message: 'down' } }));
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [{ id: 'chat-a', qualityTier: 3 }] })] });
    cleanups.push(t.cleanup);
    expect(t.gw.providerViews()[0]).toMatchObject({ modelCount: 0, modelDiscovery: [] });
    await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    expect(ids(t.gw, 'alpha')).toEqual([]);
    const view = t.gw.providerViews()[0];
    expect(view.modelCount).toBe(0);
    expect(view.modelDiscovery[0]).toMatchObject({ state: 'not-yet-discovered', strategy: 'openai-models' });
    expect(view.modelDiscovery[0].error).toContain('down');
    expect(t.gw.router.listRoutableModels()).toEqual([]);
  });

  it('discovery populates models; hints enrich tags and pricing; a hint never creates a model', async () => {
    const u = await upstream(['vendor/img-x', 'chat-a']);
    const p = spec({
      id: 'alpha',
      baseUrl: `${u.url}/v1`,
      freeTier: 'none',
      models: [],
      modelHints: [
        { match: 'vendor/img-*', tags: ['text-in', 'image-out', 'fast'], pricing: { unit: 'image', perImage: 0.01 } },
        { match: 'ghost-model', capabilities: { chat: true }, qualityTier: 3 },
      ],
    });
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    const { validation } = await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000' });
    expect(validation).toMatchObject({ ok: true, modelsFound: 2 });
    const key = t.gw.allKeys()[0];
    const models = t.gw.router.modelsFor(t.gw.getProvider('alpha')!, key);
    expect(models.map((m) => m.id).sort()).toEqual(['chat-a', 'vendor/img-x']);
    expect(models.find((m) => m.id === 'vendor/img-x')).toMatchObject({ tags: ['text-in', 'image-out', 'fast'], pricing: { perImage: 0.01 } });
    expect(models.find((m) => m.id === 'chat-a')!.capabilities.chat).toBe(true); // inferred from the id
    expect(models.some((m) => m.id === 'ghost-model')).toBe(false);
    expect(t.gw.providerViews()[0]).toMatchObject({ modelCount: 2, discovery: 'openai-models' });
  });

  it('prices come from what the listing reports (per token or per 1M), never guessed; a cited hint overrides', () => {
    const facts = LISTING_SHAPES.find((s) => s.id === 'openai-models')!.facts!;
    expect(facts({ id: 'a', pricing: { prompt: '0.00000015', completion: '0.0000006' } }).pricing).toEqual({ unit: 'token', inputPerM: 0.15, outputPerM: 0.6 });
    expect(facts({ id: 'b', pricing: { input: 0.5, output: 1.2, unit: '1M tokens' } }).pricing).toEqual({ unit: 'token', inputPerM: 0.5, outputPerM: 1.2 });
    expect(facts({ id: 'c', pricing: { prompt: '-1', completion: '-1' } }).pricing).toBeUndefined();
    expect(facts({ id: 'd' }).pricing).toBeUndefined();
    const p = spec({ id: 'alpha', freeTier: 'none', models: [], modelHints: [{ match: 'hinted', pricing: { inputPerM: 9, outputPerM: 9 }, source: 'https://alpha.example/pricing', verifiedAt: '2026-12-14' }] });
    expect(describeModel(p, 'listed', { pricing: { inputPerM: 0.15, outputPerM: 0.6 } }).pricing).toEqual({ inputPerM: 0.15, outputPerM: 0.6 });
    expect(describeModel(p, 'hinted', { pricing: { inputPerM: 0.15, outputPerM: 0.6 } }).pricing).toEqual({ inputPerM: 9, outputPerM: 9 });
    expect(describeModel(p, 'unlisted').pricing).toBeUndefined();
  });

  it('hint globs match case-insensitively; exact matches stay exact', () => {
    expect(hintMatches('*:free', 'vendor/model:free')).toBe(true);
    expect(hintMatches('*whisper*', 'Whisper-Large-V3')).toBe(true);
    expect(hintMatches('model-a', 'model-ab')).toBe(false);
  });

  it('the last discovery is persisted and survives a restart without calling the upstream', async () => {
    const u = await upstream(['chat-a', 'chat-b']);
    const p = spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [] });
    const first = await makeGateway({ providers: [p] });
    await first.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    expect(ids(first.gw, 'alpha')).toEqual(['chat-a', 'chat-b']);
    await first.gw.stop();

    await u.close();
    const second = await makeGateway({ providers: [p], dir: first.dir, dbPath: join(first.dir, 'suprov.db') });
    cleanups.push(second.cleanup);
    expect(ids(second.gw, 'alpha')).toEqual(['chat-a', 'chat-b']);
    expect(second.gw.providerViews()[0].modelDiscovery[0].state).toBe('discovered');
  });

  it('a refresh replaces a stale list; a failed refresh keeps the last good one', async () => {
    const u = await upstream(['old-model']);
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [] })] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    expect(ids(t.gw, 'alpha')).toEqual(['old-model']);

    u.setModels(['new-model']);
    await t.gw.refreshDiscoveredModels();
    expect(ids(t.gw, 'alpha')).toEqual(['new-model']);

    u.setModels(undefined);
    u.setBehavior((call, res) => json(res, 503, { error: { message: 'overloaded' } }));
    await t.gw.refreshDiscoveredModels();
    expect(ids(t.gw, 'alpha')).toEqual(['new-model']);
    expect(t.gw.providerViews()[0].modelDiscovery[0]).toMatchObject({ state: 'discovered', error: expect.stringContaining('overloaded') });
  });

  it('the periodic refresh runs in the background on its timer', async () => {
    const u = await upstream(['v1-model']);
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [] })] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    u.setModels(['v2-model']);
    t.gw.models.start(() => t.gw.allKeys(), 20);
    await expect.poll(() => ids(t.gw, 'alpha'), { timeout: 2000 }).toEqual(['v2-model']);
    t.gw.models.stop();
  });

  it('`discovery: none` offers only operator-configured model ids', async () => {
    const u = await upstream(['listed-but-ignored']);
    const p = spec({ id: 'nolist', baseUrl: `${u.url}/v1`, discovery: 'none', models: [], modelHints: [{ match: 'op-*', pricing: { unit: 'image', perImage: 0.02 } }] });
    const t = await makeGateway({ providers: [p], config: { providerModels: { nolist: ['op-a'] } } });
    cleanups.push(t.cleanup);
    const { validation } = await t.gw.addKey({ providerId: 'nolist', secret: 'sk-nolist-000000000', fields: { models: 'op-b, op-a' } });
    expect(validation).toMatchObject({ ok: true, modelsFound: 2 });
    const models = t.gw.router.modelsFor(t.gw.getProvider('nolist')!, t.gw.allKeys()[0]);
    expect(models.map((m) => m.id)).toEqual(['op-a', 'op-b']);
    expect(models[0].pricing).toMatchObject({ perImage: 0.02 });
    expect(t.gw.providerViews()[0]).toMatchObject({ discovery: 'none', modelDiscovery: [expect.objectContaining({ state: 'not-listable' })] });
  });

  it('per-model limit scopes cover the discovered models', () => {
    const p = spec({ id: 'p', limitScope: 'model', limits: { rpm: 1 }, models: [] });
    const key = { id: 'k', providerId: 'p', label: 'k', fields: {} };
    const e = new CapacityEngine(() => new Map([[p.id, p]]), { modelsOf: () => ['a', 'b'] });
    e.recordAttempt(p, key, 'a');
    expect(e.keyHeadroom(p, key).model).toBe('b'); // the key stays useful while any discovered model has room
    expect(e.check(p, key, 'b', 1).ok).toBe(true);
  });
});

describe('planning caches', () => {
  it('reuses described models per key and rebuilds them on rediscovery or a key change', async () => {
    const u = await upstream(['chat-a']);
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [{ id: 'chat-a' }, { id: 'chat-b' }] })] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000' });
    const p = t.gw.getProvider('alpha')!;
    const key = () => t.gw.allKeys().find((k) => k.providerId === 'alpha')!;
    const first = t.gw.router.modelsFor(p, key());
    expect(t.gw.router.modelsFor(p, key())).toBe(first);
    u.setModels(['chat-a', 'chat-b']);
    await t.gw.discoverKey(key().id);
    const second = t.gw.router.modelsFor(p, key());
    expect(second).not.toBe(first);
    expect(second.map((m) => m.id)).toEqual(['chat-a', 'chat-b']);
    expect(t.gw.router.modelsFor(p, { ...key(), fields: { models: 'extra-1' } }).map((m) => m.id)).toContain('extra-1');
  });
});

describe('configured models win over listings', () => {
  it("a key's models field is its whole universe; listing facts still enrich those ids", async () => {
    const u = await upstream(['listed-a', 'listed-b', 'dep-1']);
    const p = spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [] });
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    const { validation } = await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', fields: { models: 'dep-1, dep-2' } });
    expect(validation).toMatchObject({ ok: true, modelsFound: 2 });
    expect(validation!.message).toContain('2 configured model ids; listing has 3');
    expect(ids(t.gw, 'alpha')).toEqual(['dep-1', 'dep-2']);
    const key = t.gw.allKeys()[0];
    await t.gw.models.record(t.gw.getProvider('alpha')!, key, { models: ['dep-1'], facts: { 'dep-1': { contextWindow: 4242 } }, listed: true, status: 200, headers: new Headers(), latencyMs: 1 });
    expect(t.gw.router.modelsFor(t.gw.getProvider('alpha')!, key).find((m) => m.id === 'dep-1')!.contextWindow).toBe(4242);
  });

  it('`listing: catalogue` without configured ids offers nothing and reports needs-models', async () => {
    const u = await upstream(['Llama-3.3-70B-Instruct', 'gpt-4.1', 'Mistral-Large']);
    const p = spec({ id: 'foundry', baseUrl: `${u.url}/v1`, listing: 'catalogue', models: [] });
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    const { validation } = await t.gw.addKey({ providerId: 'foundry', secret: 'sk-foundry-00000000' });
    expect(validation).toMatchObject({ ok: true, modelsFound: 0 });
    expect(validation!.message).toContain("deployment names (comma-separated) in the key's models field");
    expect(ids(t.gw, 'foundry')).toEqual([]);
    expect(t.gw.router.listRoutableModels()).toEqual([]);
    const view = t.gw.providerViews()[0];
    expect(view).toMatchObject({ listing: 'catalogue', modelCount: 0 });
    expect(view.modelDiscovery[0]).toMatchObject({ state: 'needs-models', hint: expect.stringContaining('models field') });

    const key = t.gw.allKeys()[0];
    const configured = { ...key, fields: { models: 'my-gpt41' } };
    expect(t.gw.router.modelsFor(p, configured).map((m) => m.id)).toEqual(['my-gpt41']);
    expect(t.gw.models.status(p, configured).state).toBe('discovered');
  });

  describe('Azure AI Foundry tiered discovery (built-in azure-openai)', () => {
    const foundry = () => {
      const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('azure-openai')!;
      return (base: string) => ({ ...p, baseUrl: `${base}/{resource}/openai/v1` });
    };
    const deployments = {
      value: [
        { name: 'gpt-6-luna', modelName: 'gpt-6-luna', capabilities: { chat_completion: 'true' } },
        { name: 'claude-haiku-5-5', modelName: 'claude-haiku-5-5', capabilities: { chat_completion: 'true' } },
        { name: 'text-embedding-3-large', capabilities: { embeddings: 'true' } },
        { name: 'gpt-realtime-mini', capabilities: { chat_completion: 'false', completion: 'false' } },
        { name: 'hf-model', capabilities: {} },
      ],
    };

    it('lists the chat and embeddings deployments of the project; the listing is callable, so no models field is needed', async () => {
      const u = await fakeUpstream((call, res) => (call.path === '/res1/api/projects/proj/deployments' ? json(res, 200, deployments) : json(res, 404, { error: { message: 'nope' } })));
      cleanups.push(u.close);
      const p = foundry()(u.url);
      const t = await makeGateway({ providers: [p] });
      cleanups.push(t.cleanup);
      const { validation } = await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1', project: 'proj' } });
      expect(validation).toMatchObject({ ok: true, modelsFound: 3 });
      expect(ids(t.gw, 'azure-openai').sort()).toEqual(['claude-haiku-5-5', 'gpt-6-luna', 'text-embedding-3-large']);
      const embed = t.gw.router.modelsFor(p, t.gw.allKeys()[0]).find((m) => m.id === 'text-embedding-3-large')!;
      expect(embed.capabilities.embeddings).toBe(true);
      expect(embed.capabilities.chat).toBeFalsy();
      const call = u.calls.find((c) => c.path.endsWith('/deployments'))!;
      expect(call.query.get('api-version')).toBe('2025-05-15-preview');
      expect(call.headers['api-key']).toBe('az-key-000000000000');
      expect(t.gw.models.status(p, t.gw.allKeys()[0]).state).toBe('discovered');
    });

    it('the models field still overrides the discovered deployments', async () => {
      const u = await fakeUpstream((call, res) => (call.path.endsWith('/api/projects/proj/deployments') ? json(res, 200, deployments) : json(res, 404, {})));
      cleanups.push(u.close);
      const t = await makeGateway({ providers: [foundry()(u.url)] });
      cleanups.push(t.cleanup);
      await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1', project: 'proj', models: 'gpt-6-luna' } });
      expect(ids(t.gw, 'azure-openai')).toEqual(['gpt-6-luna']);
    });

    it('without a project falls back to data-plane deployments, then to the catalogue (needs-models)', async () => {
      const u = await fakeUpstream((call, res) => (call.path === '/res1/openai/deployments' ? json(res, 200, { data: [{ id: 'my-gpt', model: 'gpt-6-luna' }] }) : call.path.endsWith('/models') ? json(res, 200, listingBody(['a', 'b', 'c'])) : json(res, 404, {})));
      cleanups.push(u.close);
      const t = await makeGateway({ providers: [foundry()(u.url)] });
      cleanups.push(t.cleanup);
      await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1' } });
      expect(ids(t.gw, 'azure-openai')).toEqual(['my-gpt']);
      expect(u.calls.some((c) => c.path.includes('/api/projects/'))).toBe(false);

      u.setBehavior((call, res) => (call.path.endsWith('/models') ? json(res, 200, listingBody(['a', 'b', 'c'])) : json(res, 404, {})));
      const status = await t.gw.discoverKey(t.gw.allKeys()[0].id);
      expect(status.state).toBe('needs-models');
      expect(ids(t.gw, 'azure-openai')).toEqual([]);
    });

    it('an auth failure on the project tier is conclusive (no fallback)', async () => {
      const u = await fakeUpstream((call, res) => json(res, 401, { error: { message: 'bad key' } }));
      cleanups.push(u.close);
      const t = await makeGateway({ providers: [foundry()(u.url)] });
      cleanups.push(t.cleanup);
      const { validation } = await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1', project: 'proj' } });
      expect(validation!.ok).toBe(false);
      expect(u.calls).toHaveLength(1);
    });

    it('Claude deployments go to /anthropic/v1/messages with x-api-key; others to /openai/v1', async () => {
      const u = await fakeUpstream((call, res) => {
        if (call.path.endsWith('/api/projects/proj/deployments')) return json(res, 200, deployments);
        if (call.path === '/res1/anthropic/v1/messages') return json(res, 200, { id: 'msg_1', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } });
        return okBehavior()(call, res);
      });
      cleanups.push(u.close);
      const t = await makeGateway({ providers: [foundry()(u.url)] });
      cleanups.push(t.cleanup);
      await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1', project: 'proj' } });
      await chat(t.gw, { model: 'azure-openai/claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 });
      const msg = u.calls.find((c) => c.path === '/res1/anthropic/v1/messages')!;
      expect(msg.headers['x-api-key']).toBe('az-key-000000000000');
      expect(msg.headers['api-key']).toBeUndefined();
      expect(msg.headers['anthropic-version']).toBe('2023-06-01');
      expect(msg.body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 5 });
      await chat(t.gw, { model: 'azure-openai/gpt-6-luna', messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 });
      const oc = u.calls.find((c) => c.path === '/res1/openai/v1/chat/completions')!;
      expect(oc.headers['api-key']).toBe('az-key-000000000000');
      expect(oc.body).toMatchObject({ model: 'gpt-6-luna', max_completion_tokens: 5 });
    });
  });

  describe('Vertex AI API-key mode (built-in vertex-ai-apikey)', () => {
    const vertex = (base: string) => {
      const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('vertex-ai-apikey')!;
      return { ...p, baseUrl: p.baseUrl.replace('https://aiplatform.googleapis.com', base) };
    };

    it('validates with countTokens, offers the curated models, location defaults to global, chat goes to the OpenAI-compatible endpoint', async () => {
      const u = await fakeUpstream((call, res) => {
        if (call.path.endsWith(':countTokens')) return json(res, 200, { totalTokens: 1 });
        if (call.path.endsWith('/endpoints/openapi/chat/completions')) return json(res, 200, completion('ok', call.body.model));
        json(res, 404, {});
      });
      cleanups.push(u.close);
      const p = vertex(u.url);
      const t = await makeGateway({ providers: [p] });
      cleanups.push(t.cleanup);
      const { validation } = await t.gw.addKey({ providerId: 'vertex-ai-apikey', secret: 'AIza-test-key-0000000', fields: { project: 'proj-1' } });
      expect(validation).toMatchObject({ ok: true });
      const probe = u.calls[0];
      expect(probe.path).toBe('/v1/projects/proj-1/locations/global/publishers/google/models/gemini-2.5-flash:countTokens');
      expect(probe.headers['x-goog-api-key']).toBe('AIza-test-key-0000000');
      expect(probe.headers.authorization).toBeUndefined();
      expect(ids(t.gw, 'vertex-ai-apikey')).toContain('gemini-2.5-flash');
      expect(t.gw.models.status(p, t.gw.allKeys()[0]).state).toBe('discovered');

      await chat(t.gw, { model: 'vertex-ai-apikey/gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] });
      const c = u.calls.find((x) => x.path.endsWith('/chat/completions'))!;
      expect(c.path).toBe('/v1/projects/proj-1/locations/global/endpoints/openapi/chat/completions');
      expect(c.body.model).toBe('google/gemini-2.5-flash');
      expect(c.headers['x-goog-api-key']).toBe('AIza-test-key-0000000');
    });

    it('an explicit location and the models field override the defaults; a rejected key fails validation', async () => {
      const u = await fakeUpstream((call, res) => (call.path.includes('/locations/us-central1/') ? json(res, 200, { totalTokens: 1 }) : json(res, 403, { error: { message: 'denied' } })));
      cleanups.push(u.close);
      const t = await makeGateway({ providers: [vertex(u.url)] });
      cleanups.push(t.cleanup);
      const ok = await t.gw.addKey({ providerId: 'vertex-ai-apikey', secret: 'AIza-test-key-0000000', fields: { project: 'proj-1', location: 'us-central1', models: 'gemini-2.5-pro' } });
      expect(ok.validation!.ok).toBe(true);
      expect(u.calls[0].path).toContain('/models/gemini-2.5-pro:countTokens');
      const bad = await t.gw.addKey({ providerId: 'vertex-ai-apikey', secret: 'AIza-test-key-1111111', fields: { project: 'proj-1' } });
      expect(bad.validation!.ok).toBe(false);
    });
  });

  it('the built-in azure-openai provider is flagged as a catalogue listing', () => {
    const cat = loadCatalogue({ dirs: [builtinProvidersDir()] });
    expect(cat.providers.get('azure-openai')!.listing).toBe('catalogue');
    expect(cat.providers.get('groq')!.listing).toBe('callable');
  });
});
