import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, loadCatalogue } from '../src/index.js';
import { chat, completion, fakeUpstream, json, makeGateway } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const inr = (input: number, output: number) => ({ currency: 'INR', unit: 'per_1m_tokens', input, output });
const LISTING = {
  object: 'list',
  data: [
    { id: 'deepseekv4.1-flash-1214', type: 'chat', context_length: 1048576, pricing: inr(14, 55) },
    { id: 'glm5.3', type: 'chat', context_length: 1048576, pricing: inr(126, 390) },
    { id: 'sarvam-105b', type: 'chat', context_length: 128000, pricing: inr(10, 25) },
    { id: 'clef', type: 'decision', pricing: inr(20, 0) },
  ],
};

async function setup() {
  const u = await fakeUpstream((call, res) => {
    if (call.path === '/v2/models') return json(res, 200, LISTING);
    if (call.path === '/v2/chat/completions') return json(res, 200, completion('ok', call.body.model));
    json(res, 404, {});
  });
  cleanups.push(u.close);
  const base = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('sarvam')!;
  const p = { ...base, baseUrl: `${u.url}/v2` };
  const t = await makeGateway({ providers: [p] });
  cleanups.push(t.cleanup);
  await t.gw.addKey({ providerId: 'sarvam', secret: 'sk_test_sarvam_0000' });
  return { u, t, p };
}

describe('sarvam catalogue entry', () => {
  it('sends api-subscription-key, never converts INR list prices into USD, and keeps decision models out of chat', async () => {
    const { u, t, p } = await setup();
    expect(u.calls[0].headers['api-subscription-key']).toBe('sk_test_sarvam_0000');
    const key = t.gw.allKeys()[0];
    const facts = (id: string) => t.gw.models.describe(p, id).pricing;
    expect(facts('glm5.3')).toBeUndefined();
    const chatIds = t.gw.router.listRoutableModels().filter((m) => m.tags.includes('text-out')).map((m) => m.model.id);
    expect(chatIds.sort()).toEqual(['deepseekv4.1-flash-1214', 'glm5.3', 'sarvam-105b']);
    expect(t.gw.router.modelsFor(p, key).find((m) => m.id === 'deepseekv4.1-flash-1214')!.tags).toEqual(expect.arrayContaining(['cheap', 'fast']));
  });

  it('ships a low default priority and steers auto to the cheap models', async () => {
    const { u, t } = await setup();
    expect(t.gw.providerViews()[0].priority).toBeLessThan(0);
    const plan = t.gw.router.plan('auto', { op: 'chat', tags: ['text-out'], estTokens: 10, promptTokens: 10 });
    expect(plan.candidates[0].model.tags).toContain('cheap');
    expect(plan.candidates.at(-1)!.model.id).toBe('glm5.3');
    await chat(t.gw, { model: 'auto', messages: [{ role: 'user', content: 'Reply with just: ok' }] });
    expect(['deepseekv4.1-flash-1214', 'sarvam-105b']).toContain(u.chatCalls()[0].body.model);
  });

  it('an operator priority overrides the default', async () => {
    const { t } = await setup();
    await t.gw.setProviderSettings('sarvam', { priority: 3 });
    expect(t.gw.providerViews()[0].priority).toBe(3);
  });
});
