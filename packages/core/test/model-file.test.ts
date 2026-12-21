import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, loadCatalogue, modelIdsFromListing } from '../src/index.js';
import { chat, fakeUpstream, json, makeGateway } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('model ids from a saved listing (keys add --models-from)', () => {
  it('reads an OpenAI-style list (id, else name) and bare arrays', () => {
    expect(modelIdsFromListing({ object: 'list', data: [{ id: 'a' }, { name: 'b' }, { id: 'a' }, {}] })).toEqual(['a', 'b']);
    expect(modelIdsFromListing(['x', { id: 'y' }])).toEqual(['x', 'y']);
    expect(modelIdsFromListing({ models: [{ name: 'm1' }] })).toEqual(['m1']);
    expect(modelIdsFromListing('nonsense')).toEqual([]);
  });

  it('keeps only entries whose declared api types include the wanted one; entries declaring none are kept', () => {
    const body = {
      data: [
        { id: 'claude-x', api_types: ['messages'], category: 'textgeneration' },
        { id: 'gpt-y', api_types: ['chatcompletions', 'responses'] },
        { id: 'embed-z', api_type: 'embeddings' },
        { id: 'claude-w', api_type: 'Messages' },
        { id: 'plain' },
      ],
    };
    expect(modelIdsFromListing(body, { apiType: 'messages' })).toEqual(['claude-x', 'claude-w', 'plain']);
    expect(modelIdsFromListing(body)).toEqual(['claude-x', 'gpt-y', 'embed-z', 'claude-w', 'plain']);
  });
});

describe('anthropic-compatible self-host provider', () => {
  it('routes the key models over POST {baseUrl}/messages, no auth needed, models from the key field', async () => {
    const u = await fakeUpstream((call, res) => {
      if (call.path === '/v1/messages') return json(res, 200, { id: 'msg_1', model: 'served-id', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 1 } });
      json(res, 404, { error: { message: 'no route' } });
    });
    cleanups.push(u.close);
    const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('anthropic-compatible')!;
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    const models = modelIdsFromListing({ data: [{ id: 'claude-a', api_types: ['messages'] }, { id: 'gpt-b', api_types: ['chatcompletions'] }] }, { apiType: 'messages' }).join(',');
    const { validation } = await t.gw.addKey({ providerId: 'anthropic-compatible', baseUrl: `${u.url}/v1`, fields: { models } });
    // Servers without GET /models: the key is stored (not verified) and its models field is the universe.
    expect(validation!.ok).toBe(true);
    const key = t.gw.allKeys().find((k) => k.providerId === 'anthropic-compatible')!;
    expect(t.gw.router.modelsFor(p, key).map((m) => m.id)).toEqual(['claude-a']);
    const r = await chat(t.gw, { model: 'anthropic-compatible/claude-a', messages: [{ role: 'user', content: 'Reply with just: ok' }], max_tokens: 5 });
    expect((r.result.body as any).choices[0].message.content).toBe('ok');
    const call = u.calls.find((c) => c.path === '/v1/messages')!;
    expect(call.headers['anthropic-version']).toBe('2023-06-01');
    expect(call.headers['x-api-key']).toBeUndefined();
    expect(call.headers.authorization).toBeUndefined();
    expect(call.body).toMatchObject({ model: 'claude-a', max_tokens: 5 });
  });

  it('sends x-api-key when the key carries a secret', async () => {
    const u = await fakeUpstream((call, res) => (call.path === '/v1/messages' ? json(res, 200, { content: [{ type: 'text', text: 'ok' }], usage: {} }) : json(res, 404, {})));
    cleanups.push(u.close);
    const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('anthropic-compatible')!;
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'anthropic-compatible', secret: 'sk-self-000000000', baseUrl: `${u.url}/v1`, fields: { models: 'm1' }, validate: false });
    await chat(t.gw, { model: 'anthropic-compatible/m1', messages: [{ role: 'user', content: 'hi' }] });
    expect(u.calls.find((c) => c.path === '/v1/messages')!.headers['x-api-key']).toBe('sk-self-000000000');
  });
});
