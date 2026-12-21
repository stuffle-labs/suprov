import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, gateAllows, loadCatalogue, ModelGates, UpstreamError, type ProviderSpec } from '../src/index.js';
import { chat, embed, fakeUpstream, json, makeGateway, okBehavior, spec, viaGate, type FakeCall, type TestGateway } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const deployments = (names: string[]) => ({
  value: names.map((name) => (name.startsWith('text-embedding') ? { name, capabilities: { embeddings: 'true' } } : { name, modelName: name, capabilities: { chat_completion: 'true' } })),
});

/** Real catalogue azure-openai (Claude routed to the Anthropic endpoint) against a fake Foundry. */
async function foundry(names = ['gpt-6-luna', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'text-embedding-3-small'], extra: ProviderSpec[] = []) {
  let listed = names;
  const up = await fakeUpstream((call, res) => {
    if (call.path.endsWith('/api/projects/proj/deployments')) return json(res, 200, deployments(listed));
    if (call.path.endsWith('/anthropic/v1/messages')) return json(res, 200, { id: 'm', type: 'message', role: 'assistant', model: call.body.model, content: [{ type: 'text', text: 'claude' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } });
    return okBehavior()(call, res);
  });
  cleanups.push(up.close);
  const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('azure-openai')!;
  const az = { ...p, baseUrl: `${up.url}/{resource}/openai/v1` };
  const t = await makeGateway({ providers: [az, ...extra], config: { routing: { allowPaid: true, weights: { latency: 0 } } } });
  cleanups.push(t.cleanup);
  await t.gw.addKey({ providerId: 'azure-openai', secret: 'az-key-000000000000', fields: { resource: 'res1', project: 'proj' } });
  return { t, up, az, relist: async (n: string[]) => ((listed = n), await t.gw.refreshDiscoveredModels()) };
}

const claudeCalls = (calls: FakeCall[]) => calls.filter((c) => c.path.endsWith('/anthropic/v1/messages') || (c.body && typeof c.body === 'object' && /claude/.test(String(c.body.model))));
const msg = (model: string, extra: Record<string, unknown> = {}) => ({ model, messages: [{ role: 'user' as const, content: 'hello there' }], ...extra });
const GPT_ONLY = { mode: 'allowlist' as const, models: ['gpt-*', 'text-embedding-*'] };

async function gated(t: TestGateway, rule = GPT_ONLY) {
  await t.gw.setProviderSettings('azure-openai', { modelGate: rule });
}

describe('model gate: rule semantics', () => {
  it('allowlist admits only listed ids/globs; denylist refuses only listed; no rule admits all; listing calls are never gated', () => {
    expect(gateAllows(GPT_ONLY, 'gpt-6-luna')).toBe(true);
    expect(gateAllows(GPT_ONLY, 'claude-haiku-5-5')).toBe(false);
    expect(gateAllows(GPT_ONLY, 'brand-new-deployment')).toBe(false);
    expect(gateAllows({ mode: 'denylist', models: ['claude-*'] }, 'claude-opus-5-5')).toBe(false);
    expect(gateAllows({ mode: 'denylist', models: ['claude-*'] }, 'gpt-6-luna')).toBe(true);
    expect(gateAllows(undefined, 'claude-haiku-5-5')).toBe(true);
    expect(gateAllows(GPT_ONLY, '')).toBe(true);
  });

  it('an unreadable stored gate fails closed (nothing on that provider is callable)', () => {
    const g = new ModelGates();
    g.load({ p: { modelGate: { mode: 'sometimes', models: 'x' } as never } });
    expect(g.allows('p', 'gpt-6-luna')).toBe(false);
    expect(() => g.assert('p', 'gpt-6-luna')).toThrow(UpstreamError);
  });
});

describe('model gate: no path reaches a gated model', () => {
  it('direct azure-openai/claude-haiku-5-5 (buffered and streamed) is refused and never sent upstream', async () => {
    const { t, up } = await foundry();
    await gated(t);
    await expect(chat(t.gw, msg('azure-openai/claude-haiku-5-5'))).rejects.toMatchObject({ status: expect.any(Number) });
    await expect(chat(t.gw, msg('azure-openai/claude-haiku-5-5', { stream: true }))).rejects.toBeTruthy();
    await expect(chat(t.gw, msg('claude-haiku-5-5'))).rejects.toBeTruthy();
    expect(claudeCalls(up.calls)).toEqual([]);
    // GPT on the same provider still works.
    expect((await chat(t.gw, msg('azure-openai/gpt-6-luna'))).candidate.model.id).toBe('gpt-6-luna');
  });

  it('virtual models (auto, auto:*) and aliases never pick a gated model', async () => {
    const { t, up } = await foundry(['claude-haiku-5-5', 'claude-sonnet-5-5', 'gpt-6-luna']);
    await gated(t);
    for (let i = 0; i < 5; i++) expect((await chat(t.gw, msg('auto'))).candidate.model.id).toBe('gpt-6-luna');
    await t.gw.setPolicy({ aliases: { fast: 'azure-openai/claude-haiku-5-5' } });
    await expect(chat(t.gw, msg('fast'))).rejects.toBeTruthy();
    expect(claudeCalls(up.calls)).toEqual([]);
  });

  it('fallback and stall retries never fall through to a gated model', async () => {
    const { t, up } = await foundry(['gpt-6-luna', 'claude-haiku-5-5']);
    await gated(t);
    up.setBehavior((call, res) => (call.path.endsWith('/api/projects/proj/deployments') ? json(res, 200, deployments(['gpt-6-luna', 'claude-haiku-5-5'])) : json(res, 503, { error: { message: 'overloaded' } })));
    await expect(chat(t.gw, msg('auto'))).rejects.toBeTruthy();
    expect(claudeCalls(up.calls)).toEqual([]);
  });

  it('allowlist mode refuses models discovered later (default deny)', async () => {
    const { t, up, relist } = await foundry(['gpt-6-luna']);
    await gated(t, { mode: 'allowlist', models: ['gpt-6-luna'] });
    await relist(['gpt-6-luna', 'claude-fable-5-2', 'gpt-7-preview']);
    await expect(chat(t.gw, msg('azure-openai/claude-fable-5-2'))).rejects.toBeTruthy();
    await expect(chat(t.gw, msg('azure-openai/gpt-7-preview'))).rejects.toBeTruthy();
    expect(t.gw.offeredModels('azure-openai')!.filter((m) => !m.enabled).map((m) => m.id).sort()).toEqual(['claude-fable-5-2', 'gpt-7-preview']);
    expect(up.chatCalls().filter((c) => c.body.model !== 'gpt-6-luna')).toEqual([]);
    expect(claudeCalls(up.calls)).toEqual([]);
  });

  it('the protocol layer itself refuses (backoffice tests, health probes, discovery-triggered calls): no network call', async () => {
    const { t, up, az } = await foundry();
    await gated(t);
    const key = t.gw.allKeys().find((k) => k.providerId === 'azure-openai')!;
    const before = up.calls.length;
    const proto = t.gw.protocols.for(t.gw.getProvider('azure-openai')!);
    await expect(proto.chat(msg('claude-haiku-5-5'), { provider: az, key, model: 'claude-haiku-5-5' })).rejects.toMatchObject({ kind: 'client', status: 403 });
    await expect(proto.chatStream(msg('claude-haiku-5-5'), { provider: az, key, model: 'claude-haiku-5-5' })).rejects.toMatchObject({ status: 403 });
    expect(up.calls.length).toBe(before);
    // Model listing (model-independent) still works, so discovery keeps the list current.
    await expect(t.gw.discoverKey(key.id)).resolves.toBeTruthy();
  });

  it('embeddings honour the gate too', async () => {
    const { t } = await foundry();
    await gated(t, { mode: 'allowlist', models: ['gpt-*'] });
    await expect(embed(t.gw, { model: 'azure-openai/text-embedding-3-small', input: 'x' })).rejects.toBeTruthy();
    await gated(t);
    expect((await embed(t.gw, { model: 'azure-openai/text-embedding-3-small', input: 'x' })).candidate.model.id).toBe('text-embedding-3-small');
  });

  it('the gate is per provider instance: Claude through another provider stays allowed', async () => {
    const other = await fakeUpstream(okBehavior(['claude-haiku-5-5']));
    cleanups.push(other.close);
    const anthro = spec({ id: 'other-claude', baseUrl: `${other.url}/v1`, freeTier: 'trial', models: [{ id: 'claude-haiku-5-5', capabilities: { chat: true } }] });
    const { t, up } = await foundry(undefined, [anthro]);
    await t.gw.addKey({ providerId: 'other-claude', secret: 'sk-other-000000000000' });
    await gated(t);
    expect((await viaGate(t.gw, 'chat', msg('other-claude/claude-haiku-5-5'))).candidate.provider.id).toBe('other-claude');
    expect(claudeCalls(up.calls)).toEqual([]);
  });

  it('lifting the gate takes effect on the next call', async () => {
    const { t } = await foundry(['gpt-6-luna', 'claude-haiku-5-5']);
    await gated(t);
    await expect(chat(t.gw, msg('azure-openai/claude-haiku-5-5'))).rejects.toBeTruthy();
    await t.gw.setProviderSettings('azure-openai', { modelGate: null });
    expect((await chat(t.gw, msg('azure-openai/claude-haiku-5-5'))).candidate.model.id).toBe('claude-haiku-5-5');
  });
});

describe('key rotation clears the old credential state', () => {
  it('a secret rotated under the same key id leaves auth-failed and cooldowns behind and is rediscovered', async () => {
    const up = await fakeUpstream(okBehavior(['m']));
    cleanups.push(up.close);
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${up.url}/v1` })] });
    cleanups.push(t.cleanup);
    up.setModels(['m']);
    const { key } = await t.gw.addKey({ providerId: 'alpha', secret: 'sk-old-0000000000000' });
    await t.gw.start();
    t.gw.availability.observe('alpha', key.id, { kind: 'auth-failed', reason: 'credential refused (401)' });
    t.gw.capacity.recordCreditsDepleted(t.gw.getProvider('alpha')!, t.gw.allKeys()[0]);
    expect(t.gw.availability.routable('alpha', key.id)).toBe(false);
    await expect(chat(t.gw, msg('alpha/m'))).rejects.toBeTruthy();
    const src = t.gw.keySource;
    const list = src.list.bind(src);
    src.list = async () => (await list()).map((k) => (k.id === key.id ? { ...k, secret: 'sk-new-1111111111111' } : k));
    await t.gw.reloadKeys();
    expect(t.gw.availability.routable('alpha', key.id)).toBe(true);
    expect((await chat(t.gw, msg('alpha/m'))).candidate.provider.id).toBe('alpha');
    // Unchanged secrets keep their state.
    t.gw.availability.observe('alpha', key.id, { kind: 'auth-failed', reason: 'again' });
    await t.gw.reloadKeys();
    expect(t.gw.availability.routable('alpha', key.id)).toBe(false);
  });
});
