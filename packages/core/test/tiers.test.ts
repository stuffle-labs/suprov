import { afterEach, describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { buildOperation, type ConsumerTier, type Gateway } from '../src/index.js';
import { chat, completion, fakeUpstream, json, LISTING_PATH, listingBody, makeGateway, spec, type FakeCall, type TestGateway } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type Answer = (call: FakeCall, res: ServerResponse) => void;
const ok: Answer = (call, res) => json(res, 200, completion(`hi from ${call.body.model}`, call.body.model));
const fail = (status: number, body: unknown = { error: { message: `upstream ${status}` } }, headers: Record<string, string> = {}): Answer => (_c, res) => json(res, status, body, headers);

async function provider(models: string[], answer: () => Answer) {
  const u = await fakeUpstream((call, res) => {
    if (LISTING_PATH.test(call.path)) return json(res, 200, listingBody(models));
    if (call.body?.stream) return answer()(call, res);
    return answer()(call, res);
  });
  cleanups.push(u.close);
  return u;
}

async function gateway(defs: Array<{ id: string; url: string; extra?: Parameters<typeof spec>[0] }>, routing: Record<string, unknown> = {}): Promise<TestGateway> {
  const providers = defs.map((d) => spec({ ...d.extra, id: d.id, baseUrl: `${d.url}/v1` }));
  const t = await makeGateway({ providers, config: { routing: { weights: { latency: 0 }, ...routing } } });
  cleanups.push(t.cleanup);
  for (const d of defs) await t.gw.addKey({ providerId: d.id, secret: `sk-test-${d.id}-0000000000`, validate: true });
  return t;
}

const msg = (model = 'auto') => ({ model, messages: [{ role: 'user' as const, content: 'hello there' }] });

/** Routes like the gate does for a consumer of `tier` (the internal edition sets it from the policy). */
async function asTier(gw: Gateway, model: string, tier?: ConsumerTier, freeFallback?: boolean) {
  return gw.router.execute(model, { op: 'chat', tags: ['text-in', 'text-out'], estTokens: 20, promptTokens: 10 }, (c) => c.protocol.chat(msg(c.model.id), { provider: c.provider, key: c.key, model: c.model.id }), { tier, freeFallback });
}

describe('failover without user-visible errors', () => {
  it('429, 402 and 5xx on three providers: the fourth answers, and each failing key leaves routing in the right state', async () => {
    const rl = await provider(['m'], () => fail(429, { error: { message: 'rate limit' } }, { 'retry-after': '30' }));
    const broke = await provider(['m'], () => fail(402, { error: { message: 'insufficient credits' } }));
    const down = await provider(['m'], () => fail(503));
    const good = await provider(['m'], () => ok);
    const { gw } = await gateway(
      [
        { id: 'a-rl', url: rl.url, extra: { id: 'a-rl', defaultPriority: 10 } },
        { id: 'b-credits', url: broke.url, extra: { id: 'b-credits', defaultPriority: 9 } },
        { id: 'c-down', url: down.url, extra: { id: 'c-down', defaultPriority: 8 } },
        { id: 'd-good', url: good.url, extra: { id: 'd-good', defaultPriority: -10 } },
      ],
      { weights: { headroom: 0, latency: 0, errorRate: 0, cost: 0, quality: 0, local: 0, priority: 5 }, maxAttempts: 4 },
    );
    const o = await chat(gw, msg('auto'));
    expect(o.candidate.provider.id).toBe('d-good');
    expect(o.attempts.map((a) => a.status ?? 200)).toEqual([429, 402, 503, 200]);
    const key = (id: string) => gw.allKeys().find((k) => k.providerId === id)!.id;
    expect(gw.availability.get('a-rl', key('a-rl'))).toMatchObject({ state: 'rate-limited', source: 'headers' });
    expect(gw.availability.get('b-credits', key('b-credits'))).toMatchObject({ state: 'suspended-unknown' });
    expect(gw.availability.get('c-down', key('c-down'))).toMatchObject({ state: 'degraded' });

    // The next request skips the rate-limited and suspended keys entirely: no wasted attempt.
    const again = await chat(gw, msg('auto'));
    expect(again.attempts.map((a) => a.provider)).toEqual(['c-down', 'd-good']);
    expect(rl.chatCalls()).toHaveLength(1);
    expect(broke.chatCalls()).toHaveLength(1);
  });

  it('streams fall back before the first token (429 / 5xx), never after it', async () => {
    const rl = await provider(['m'], () => fail(429, { error: { message: 'rate limit' } }));
    const good = await provider(['m'], () => (call, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: 'c', object: 'chat.completion.chunk', created: 1, model: call.body.model };
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    const { gw } = await gateway([
      { id: 'first', url: rl.url, extra: { id: 'first', defaultPriority: 10 } },
      { id: 'second', url: good.url, extra: { id: 'second', defaultPriority: -10 } },
    ], { weights: { headroom: 0, latency: 0, errorRate: 0, cost: 0, quality: 0, local: 0, priority: 5 } });
    const ctx = await gw.execute(buildOperation('chat-stream', { ...msg('auto'), stream: true }) as never);
    expect(ctx.error).toBeUndefined();
    expect(ctx.result!.outcome!.candidate.provider.id).toBe('second');
    let text = '';
    for await (const ch of ctx.result!.stream as AsyncIterable<{ choices?: Array<{ delta?: { content?: string } }> }>) text += ch.choices?.[0]?.delta?.content ?? '';
    expect(text).toBe('ok');
  });
});

describe('consumer tiers', () => {
  async function mixed(routing: Record<string, unknown> = {}) {
    const free = await provider(['llama:free', 'gpt-big'], () => ok);
    const paid = await provider(['gemini-pro'], () => ok);
    const credit = await provider(['deepseek-flash', 'deepseek-pro'], () => ok);
    const t = await gateway(
      [
        { id: 'agg', url: free.url, extra: { id: 'agg', freeTier: 'daily', freeModels: 'hinted', models: [{ id: 'llama:free', free: true }, { id: 'gpt-big', pricing: { inputPerM: 5, outputPerM: 15 } }] } },
        { id: 'vertex', url: paid.url, extra: { id: 'vertex', freeTier: 'none', models: [{ id: 'gemini-pro', pricing: { inputPerM: 1, outputPerM: 4 } }] } },
        { id: 'credit', url: credit.url, extra: { id: 'credit', freeTier: 'trial', models: [{ id: 'deepseek-flash' }, { id: 'deepseek-pro' }] } },
      ],
      { primaryProviders: ['vertex'], ...routing },
    );
    return { ...t, free, paid, credit };
  }

  it('free consumers only ever reach free models, whatever they ask for', async () => {
    const { gw, paid, credit } = await mixed();
    for (const model of ['auto', 'auto:fast', 'auto:free', 'luna', 'gpt-4o']) {
      for (let i = 0; i < 3; i++) {
        const r = await asTier(gw, model, 'free');
        expect(r.outcome.candidate.model.id, model).toBe('llama:free');
      }
    }
    expect(paid.chatCalls()).toHaveLength(0);
    expect(credit.chatCalls()).toHaveLength(0);
    await expect(asTier(gw, 'vertex/gemini-pro', 'free')).rejects.toMatchObject({ details: { rejected: [expect.objectContaining({ reason: expect.stringMatching(/free models only/) })] } });
    await expect(asTier(gw, 'agg/gpt-big', 'free')).rejects.toMatchObject({ details: { rejected: [expect.objectContaining({ reason: 'consumer tier free: free models only' })] } });
  });

  it('free consumers fall over to operator free-use models (cheap credit models) until the daily budget is spent', async () => {
    const { gw, free, credit } = await mixed({ freeUse: { credit: { models: ['*flash*'], dailyRequests: 2 } } });
    const aggKey = gw.allKeys().find((k) => k.providerId === 'agg')!;
    gw.availability.observe('agg', aggKey.id, { kind: 'credits-depleted', source: 'credits-api', reason: 'free requests used up', until: Date.now() + 5 * 3_600_000 });
    const served = [await asTier(gw, 'auto:free', 'free'), await asTier(gw, 'luna', 'free')];
    expect(served.map((r) => r.outcome.candidate.model.id)).toEqual(['deepseek-flash', 'deepseek-flash']);
    expect(credit.chatCalls().map((c) => c.body.model)).toEqual(['deepseek-flash', 'deepseek-flash']);
    await expect(asTier(gw, 'auto:free', 'free')).rejects.toMatchObject({ code: 'no_capacity' });
    const status = gw.freeUse.status(gw.getProvider('credit')!, gw.allKeys().find((k) => k.providerId === 'credit')!)!;
    expect(status).toMatchObject({ requests: 2, requestLimit: 2, exhausted: true });
  });

  it('paid consumers go to the primary providers first, then free fallback (unless switched off)', async () => {
    const { gw, paid } = await mixed();
    expect((await asTier(gw, 'auto', 'paid')).outcome.candidate.provider.id).toBe('vertex');
    const vKey = gw.allKeys().find((k) => k.providerId === 'vertex')!;
    for (let i = 0; i < 3; i++) gw.availability.observe('vertex', vKey.id, { kind: 'server-error', reason: '503' });
    const fb = await asTier(gw, 'auto', 'paid');
    expect(fb.outcome.candidate.provider.id).not.toBe('vertex');
    await expect(asTier(gw, 'auto', 'paid', false)).rejects.toMatchObject({ code: 'no_capacity' });
  });
});
