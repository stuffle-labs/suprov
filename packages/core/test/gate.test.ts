import { afterEach, describe, expect, it } from 'vitest';
import { buildOperation, createApp, HookRejection, type EditionPlugin, type GateContext, type GateStage, publicEdition, Gateway, SqliteStore, SuprovConfig, silentLogger } from '../src/index.js';
import { authed, fakeUpstream, json, makeGateway, MASTER, okBehavior, spec, TEST_TOKEN } from './helpers.js';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe('gate pipeline', () => {
  it('runs the built-in stages in order', async () => {
    const t = await makeGateway({ providers: [] });
    cleanups.push(t.cleanup);
    expect(t.gw.gate.order).toEqual(['request-id', 'auth-context', 'audit-log', 'error-normalization', 'policy', 'accounting', 'input-safety', 'token-count', 'pricing', 'quota-reservation', 'dispatch']);
  });

  it('every operation records usage, cost, trace and settles capacity (non-stream and stream)', async () => {
    const up = await fakeUpstream(okBehavior());
    cleanups.push(up.close);
    const t = await makeGateway({ providers: [spec({ id: 'paid', baseUrl: `${up.url}/v1`, freeTier: 'none', models: [{ id: 'm', capabilities: { chat: true }, pricing: { inputPerM: 1, outputPerM: 1 } }] })] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'paid', secret: 'sk-paid-0000000000', validate: false });

    const ctx = await t.gw.execute(buildOperation('chat', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }));
    expect(ctx.error).toBeUndefined();
    expect(ctx.trace).toEqual(expect.arrayContaining(['policy' in ctx ? '' : 'privacy-floor:standard', 'route:paid/m', 'quota:settled']));
    expect(ctx.actualCost).toMatchObject({ unit: 'token', usd: 15 / 1e6 });
    expect(ctx.estimatedCost?.usd).toBeGreaterThan(0);

    const s = await t.gw.execute(buildOperation('chat-stream', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    expect(s.actualCost).toBeUndefined(); // post-stages wait for the stream
    for await (const _ of s.result!.stream!) void _;
    await s.finished;
    expect(s.result!.usage).toMatchObject({ inputTokens: 7, outputTokens: 2, reported: true });
    expect(s.actualCost?.usd).toBeCloseTo(9 / 1e6);
    const usage = await t.store.usageSummary(0);
    expect(usage.requests).toBe(2);
    expect(usage.costUsd).toBeCloseTo(24 / 1e6);
  });

  it('refusals are normalised, audited and counted', async () => {
    const t = await makeGateway({ providers: [] });
    cleanups.push(t.cleanup);
    const ctx = await t.gw.execute(buildOperation('chat', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }));
    expect(ctx.error).toMatchObject({ status: 503, code: 'no_eligible_provider' });
    expect(ctx.record).toMatchObject({ ok: false, status: 503 });
    expect(ctx.trace.at(-1)).toBe('reject:no_eligible_provider');
    expect((await t.store.usageSummary(0)).failed).toBe(1);
  });
});

describe('audit log', () => {
  it('writes one redacted structured line per call; upstream secrets never reach the log', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const up = await fakeUpstream((call, res) => json(res, 401, { error: { message: 'invalid key sk-or-v1-0123456789abcdef0123456789abcdef0123' } }));
    up.setModels(['m']);
    cleanups.push(up.close);
    const t = await makeGateway({ providers: [spec({ id: 'alpha', baseUrl: `${up.url}/v1` })] });
    cleanups.push(t.cleanup);
    const logger = { debug() {}, warn() {}, error() {}, info: (msg: string, d?: Record<string, unknown>) => void (msg === 'gate' && lines.push(d!)) };
    const { composeGate } = await import('../src/index.js');
    const { gate } = composeGate({ config: () => t.gw.config, policy: () => t.gw.getPolicy(), store: t.store, logger, telemetry: () => ({ event() {} }), edition: t.gw.edition, router: t.gw.router, capacity: t.gw.capacity, virtualModels: () => t.gw.virtualModels, artifacts: t.gw.artifacts });
    await t.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    const ctx = await gate.execute(buildOperation('chat', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }));
    expect(ctx.error).toBeDefined();
    await gate.execute(buildOperation('models', {}));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'chat', ok: false, provider: undefined });
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain('sk-or-v1-0123456789');
    expect(text).not.toContain('sk-alpha-0000000000');
    expect(text).toContain('[REDACTED]');
  });

  it('listing models is not metered as usage', async () => {
    const t = await makeGateway({ providers: [] });
    cleanups.push(t.cleanup);
    await t.gw.execute(buildOperation('models', {}));
    expect((await t.store.usageSummary(0)).requests).toBe(0);
  });
});

describe('edition stages', () => {
  async function withEdition(edition: EditionPlugin) {
    const up = await fakeUpstream(okBehavior());
    cleanups.push(up.close);
    mkdirSync(join(process.cwd(), '.test-tmp'), { recursive: true });
    const dir = mkdtempSync(join(process.cwd(), '.test-tmp', 'ed-'));
    const config = SuprovConfig.parse({ accessToken: TEST_TOKEN, discoverLocal: false, poller: { enabled: false }, clientRateLimitPerMin: 0 });
    const gw = new Gateway({ config, store: new SqliteStore(join(dir, 'db')), masterKey: MASTER, home: dir, edition, providers: [spec({ id: 'alpha', baseUrl: `${up.url}/v1` })], logger: silentLogger });
    await gw.init();
    await gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    cleanups.push(async () => {
      await gw.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    return { gw, app: createApp(gw), up };
  }

  it('editions insert their own GateStage after policy', async () => {
    const seen: string[] = [];
    const guard: GateStage = {
      name: 'abuse-guard',
      async run(ctx: GateContext, next) {
        seen.push(ctx.op.kind);
        if (ctx.op.requestedModel === 'blocked') throw new HookRejection('blocked by guard', 429, 'guard', 30);
        await next();
      },
    };
    const { gw, app } = await withEdition({ ...publicEdition, name: 'guarded', gateStages: () => [{ stage: guard, placement: { after: 'policy' } }] });
    expect(gw.gate.order.indexOf('abuse-guard')).toBe(gw.gate.order.indexOf('policy') + 1);
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'blocked', messages: [{ role: 'user', content: 'x' }] }) }));
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('30');
    expect(((await r.json()) as any).error.code).toBe('guard');
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }) }))).status).toBe(200);
    expect(seen).toEqual(['chat', 'chat']);
  });

  it('legacy onRequest/onResponse hooks are adapted into the pipeline with cost and trace', async () => {
    const responses: Array<Record<string, unknown>> = [];
    const { gw, app, up } = await withEdition({
      ...publicEdition,
      name: 'hooks',
      onRequest: () => ({ privacy: 'local-only' as const }),
      onResponse: (r) => void responses.push(r as never),
    });
    expect(gw.gate.order).toContain('edition-hooks');
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }) }));
    expect(r.status).toBe(503); // privacy tightened to local-only: no local provider
    expect(up.chatCalls()).toHaveLength(0);
    expect(responses[0]).toMatchObject({ ok: false, status: 503, kind: 'chat', endpoint: 'chat' });
    expect(responses[0].trace).toEqual(expect.arrayContaining(['edition:allow', 'reject:no_eligible_provider']));
  });
});
