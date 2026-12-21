import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafeBind, createApp, EncryptedKeyStore, maskSecret, open, seal, SqliteStore, redact, redactString } from '../src/index.js';
import { authed, fakeUpstream, json, makeGateway, MASTER, okBehavior, spec, type FakeUpstream } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const j = (r: Response): Promise<any> => r.json();

const SECRET = 'sk-or-v1-SUPERSECRETVALUE1234567890abcd';

async function env(opts: { config?: Record<string, unknown>; behavior?: Parameters<typeof fakeUpstream>[0]; extra?: Record<string, unknown> } = {}) {
  const up: FakeUpstream = await fakeUpstream(opts.behavior ?? okBehavior(['chat-1', 'emb-1']));
  cleanups.push(up.close);
  const providers = [
    spec({ id: 'alpha', baseUrl: `${up.url}/v1`, models: [{ id: 'chat-1', capabilities: { chat: true, tools: true }, qualityTier: 2, free: true, pricing: { inputPerM: 1, outputPerM: 2 } }, { id: 'emb-1', capabilities: { embeddings: true } }], ...(opts.extra ?? {}) }),
    spec({ id: 'cf', baseUrl: `${up.url}/accounts/{accountId}/ai/v1`, apiStyle: 'cloudflare', auth: { type: 'bearer', extraFields: [{ name: 'accountId', required: true }] }, models: [] }),
  ];
  const t = await makeGateway({ providers, config: opts.config });
  cleanups.push(t.cleanup);
  const app = createApp(t.gw);
  return { ...t, up, app };
}

async function addKey(app: ReturnType<typeof createApp>, body: Record<string, unknown> = { providerId: 'alpha', secret: SECRET, label: 'mine' }) {
  return app.request('/admin/api/keys', authed({ method: 'POST', body: JSON.stringify(body) }));
}

describe('auth', () => {
  it('requires the bearer token on /v1 and /admin, not on /healthz', async () => {
    const { app } = await env();
    expect((await app.request('/healthz')).status).toBe(200);
    expect((await app.request('/v1/models')).status).toBe(401);
    expect((await app.request('/v1/models', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await app.request('/admin/api/providers')).status).toBe(401);
    expect((await app.request('/v1/models', authed())).status).toBe(200);
    expect((await app.request('/admin/api/providers', authed())).status).toBe(200);
    const body = await j(await app.request('/v1/chat/completions', { method: 'POST', body: '{}' }));
    expect(body.error.type).toBe('authentication_error');
  });

  it('refuses to bind beyond loopback without the token', async () => {
    const { gw } = await env({ config: { host: '0.0.0.0', requireToken: false } });
    expect(() => assertSafeBind(gw)).toThrow(/refusing to bind/);
    const ok = await env({ config: { host: '0.0.0.0', requireToken: true } });
    expect(() => assertSafeBind(ok.gw)).not.toThrow();
  });

  it('rejects non-loopback Host headers when bound to localhost (DNS rebinding)', async () => {
    const { app } = await env();
    expect((await app.request('http://evil.example/healthz')).status).toBe(421);
    expect((await app.request('http://localhost:8787/healthz')).status).toBe(200);
  });
});

describe('CORS', () => {
  it('allows localhost and configured extension origins only', async () => {
    const { app } = await env({ config: { corsOrigins: ['chrome-extension://abcdefghijklmnop'] } });
    const pre = (origin: string) => app.request('/v1/models', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET' } });
    expect((await pre('http://localhost:5173')).headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect((await pre('chrome-extension://abcdefghijklmnop')).status).toBe(204);
    expect((await pre('https://evil.example')).status).toBe(403);
    const r = await app.request('/v1/models', authed({ headers: { origin: 'https://evil.example' } }));
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('keys: encrypted at rest and masked', () => {
  it('stores ciphertext only, masks in the API, and decrypts for upstream calls', async () => {
    const { app, dir, up, gw } = await env();
    const res = await addKey(app);
    expect(res.status).toBe(201);
    const created = await j(res);
    expect(created.key.masked).toBe('sk-…abcd');
    expect(JSON.stringify(created)).not.toContain('SUPERSECRET');
    expect(created.validation.ok).toBe(true);

    const list = await j(await app.request('/admin/api/keys', authed()));
    expect(list.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('SUPERSECRET');

    await gw.capacity.flush();
    await gw.store.close();
    const db = new DatabaseSync(join(dir, 'suprov.db'));
    const rows = db.prepare('SELECT * FROM keys').all() as Array<Record<string, string>>;
    db.close();
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain('SUPERSECRET');
    expect(rows[0].ciphertext.length).toBeGreaterThan(20);
    // Upstream got the real key.
    expect(up.calls.at(-1)!.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  it('ciphertext is bound to the master key and key id (tampering fails)', async () => {
    const s = seal('hello', MASTER, 'a');
    expect(open(s, MASTER, 'a')).toBe('hello');
    expect(() => open(s, MASTER, 'b')).toThrow();
    expect(() => open(s, Buffer.alloc(32, 1), 'a')).toThrow();
  });

  it('keys survive a restart with the same master key', async () => {
    const { dir, gw } = await env();
    await gw.addKey({ providerId: 'alpha', secret: SECRET, validate: false });
    await gw.stop();
    const store = new SqliteStore(join(dir, 'suprov.db'));
    await store.init();
    const ks = new EncryptedKeyStore(store, MASTER);
    expect((await ks.list())[0].secret).toBe(SECRET);
    await store.close();
  });

  it('masks short and prefixed secrets safely', () => {
    expect(maskSecret('gsk_abcdefghijklmnop1234')).toBe('gsk-…1234');
    expect(maskSecret('short')).toBe('…');
    expect(maskSecret('abcdefghijklmnopqrstuvwxyz')).toBe('…wxyz');
  });

  it('requires extra fields (accountId) and substitutes them into the URL', async () => {
    const { app, up } = await env();
    const bad = await addKey(app, { providerId: 'cf', secret: 'cf-token-xxxxxxxxxxxx' });
    expect(bad.status).toBe(400);
    const good = await addKey(app, { providerId: 'cf', secret: 'cf-token-xxxxxxxxxxxx', fields: { accountId: 'acc123' }, validate: false });
    expect(good.status).toBe(201);
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'cf/chat-1', messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(200);
    expect(up.chatCalls().at(-1)!.path).toBe('/accounts/acc123/ai/v1/chat/completions');
  });

  it('log redaction scrubs credentials', () => {
    expect(redactString(`calling with Bearer ${SECRET}`)).toBe('calling with Bearer [REDACTED]');
    expect(redactString('https://x/y?key=AIzaSyABCDEFGHIJKLMNOP&z=1')).toBe('https://x/y?key=[REDACTED]&z=1');
    expect(redact({ headers: { authorization: 'Bearer abc', 'x-api-key': 'k' }, msg: `got ${SECRET}` })).toEqual({ headers: { authorization: '[REDACTED]', 'x-api-key': '[REDACTED]' }, msg: 'got [REDACTED]' });
  });
});

describe('/v1 API', () => {
  it('lists virtual and explicit models', async () => {
    const { app } = await env();
    await addKey(app);
    const body = await j(await app.request('/v1/models', authed()));
    const ids = body.data.map((m: { id: string }) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['auto', 'auto:fast', 'auto:reasoning', 'auto:private', 'auto:free', 'alpha/chat-1', 'alpha/emb-1']));
    expect(ids).not.toContain('cf/m'); // no key configured
  });

  it('non-stream chat returns OpenAI shape with routing headers and usage', async () => {
    const { app, up } = await env();
    await addKey(app);
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'auto' }) }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-provider')).toBe('alpha');
    expect(r.headers.get('x-suprov-model')).toBe('alpha/chat-1');
    expect(r.headers.get('x-suprov-attempts')).toBe('1');
    const body = await j(r);
    expect(body.object).toBe('chat.completion');
    expect(body.model).toBe('alpha/chat-1');
    expect(body.usage.total_tokens).toBe(15);
    const sent = up.chatCalls().at(-1)!.body;
    expect(sent.model).toBe('chat-1');
    expect(sent.tools).toEqual(tools);
    expect(sent.tool_choice).toBe('auto');
  });

  it('routing headers can be hidden', async () => {
    const { app } = await env({ config: { exposeRoutingHeaders: false } });
    await addKey(app);
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-provider')).toBeNull();
  });

  it('streams SSE through from the upstream with usage in the final chunk', async () => {
    const { app, up } = await env();
    await addKey(app);
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(r.headers.get('x-suprov-provider')).toBe('alpha');
    const text = await r.text();
    const events = text.split('\n\n').filter(Boolean).map((e) => e.replace(/^data: /, ''));
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hello');
    expect(chunks.every((c) => c.object === 'chat.completion.chunk' && c.model === 'alpha/chat-1')).toBe(true);
    expect(chunks.at(-1).usage).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
    expect(up.chatCalls().at(-1)!.body.stream_options).toEqual({ include_usage: true });
  });

  it('streaming falls back before the first byte when the first provider fails', async () => {
    const bad = await fakeUpstream((call, res) => (call.path.endsWith('/chat/completions') ? json(res, 503, { error: { message: 'down' } }) : okBehavior(['chat-1', 'emb-1'])(call, res)));
    cleanups.push(bad.close);
    const { app, gw } = await env({ extra: { models: [{ id: 'chat-1', qualityTier: 1 }] } });
    // Register a second provider pointed at the failing upstream that would rank first.
    const failing = spec({ id: 'zeta', baseUrl: `${bad.url}/v1`, models: [{ id: 'chat-1', qualityTier: 3 }] });
    gw.getProviders().set('zeta', failing);
    await gw.addKey({ providerId: 'zeta', secret: 'sk-zeta-000000000000', validate: false });
    await addKey(app);
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-provider')).toBe('alpha');
    expect(r.headers.get('x-suprov-attempts')).toBe('2');
    expect(await r.text()).toContain('[DONE]');
    expect(gw.router.metrics.predictionMisses).toBe(1);
  });

  it('a stream that stalls between chunks fails after streamIdleTimeoutMs instead of hanging', async () => {
    const stalls: Array<() => void> = [];
    const { app } = await env({
      config: { streamIdleTimeoutMs: 1000 },
      behavior: (call, res) => {
        if (!call.path.endsWith('/chat/completions')) return okBehavior(['chat-1', 'emb-1'])(call, res);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'chat-1', choices: [{ index: 0, delta: { content: 'Hel' }, finish_reason: null }] })}\n\n`);
        stalls.push(() => res.end());
      },
    });
    cleanups.push(async () => stalls.forEach((end) => end()));
    await addKey(app);
    const t0 = Date.now();
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }));
    const text = await r.text();
    expect(text).toContain('"content":"Hel"');
    expect(text).toContain('stream_interrupted');
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a stream with no first chunk is a stall: retried once on the same only candidate, then served', async () => {
    const stalls: Array<() => void> = [];
    let calls = 0;
    const { app } = await env({
      config: { firstByteTimeoutMs: 1000 },
      behavior: (call, res) => {
        if (!call.path.endsWith('/chat/completions')) return okBehavior(['chat-1', 'emb-1'])(call, res);
        calls++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (calls === 1) return void stalls.push(() => res.end());
        res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'chat-1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      },
    });
    cleanups.push(async () => stalls.forEach((end) => end()));
    await addKey(app);
    const t0 = Date.now();
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }));
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-attempts')).toBe('2');
    expect(text).toContain('"content":"ok"');
    expect(calls).toBe(2);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('a buffered call with no response headers is a stall (when opted in): retried once, a second stall ends the request', async () => {
    const stalls: Array<() => void> = [];
    let calls = 0;
    const { app } = await env({
      config: { firstByteTimeoutMs: 1000, bufferedFirstByteTimeout: true },
      behavior: (call, res) => {
        if (!call.path.endsWith('/chat/completions')) return okBehavior(['chat-1', 'emb-1'])(call, res);
        calls++;
        stalls.push(() => res.destroy());
      },
    });
    cleanups.push(async () => stalls.forEach((end) => end()));
    await addKey(app);
    const t0 = Date.now();
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(502);
    expect(calls).toBe(2);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('streams from an upstream that ignores stream:true and returns JSON', async () => {
    const { app } = await env({ behavior: (call, res) => (call.path.endsWith('/chat/completions') ? json(res, 200, { id: 'x', object: 'chat.completion', created: 1, model: 'chat-1', choices: [{ index: 0, message: { role: 'assistant', content: 'plain' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) : okBehavior(['chat-1', 'emb-1'])(call, res)) });
    await addKey(app);
    const text = await (await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) }))).text();
    expect(text).toContain('"content":"plain"');
    expect(text).toContain('[DONE]');
  });

  it('embeddings endpoint', async () => {
    const { app } = await env();
    await addKey(app);
    const r = await app.request('/v1/embeddings', authed({ method: 'POST', body: JSON.stringify({ model: 'auto:embed', input: ['a', 'b', 'c'] }) }));
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.data).toHaveLength(3);
    expect(body.model).toBe('alpha/emb-1');
  });

  it('validates input and enforces body size limits', async () => {
    const { app } = await env({ config: { maxBodyBytes: 1024 } });
    await addKey(app);
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: '{"messages":[]}' }))).status).toBe(400);
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: 'not json' }))).status).toBe(400);
    const big = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] });
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: big }))).status).toBe(413);
  });

  it('per-client rate limit', async () => {
    const { app } = await env({ config: { clientRateLimitPerMin: 2 } });
    expect((await app.request('/v1/models', authed())).status).toBe(200);
    expect((await app.request('/v1/models', authed())).status).toBe(200);
    const r = await app.request('/v1/models', authed());
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
  });

  it('503 with explanation when nothing is configured', async () => {
    const { app } = await env();
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBe(503);
    expect((await j(r)).error.message).toMatch(/suprov init/);
  });
});

describe('admin API', () => {
  it('PATCH modelGate: the dashboard toggle persists the gate, which refuses the model at once; bad gates are refused', async () => {
    const { app, up, gw } = await env();
    await addKey(app);
    const chat1 = () => app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'alpha/chat-1', messages: [{ role: 'user', content: 'hi' }] }) }));
    const patched = await j(await app.request('/admin/api/providers/alpha', authed({ method: 'PATCH', body: JSON.stringify({ modelGate: { mode: 'denylist', models: ['chat-1'] } }) })));
    expect(patched.modelGate).toEqual({ mode: 'denylist', models: ['chat-1'] });
    expect((await chat1()).status).toBeGreaterThanOrEqual(400);
    expect(up.chatCalls()).toHaveLength(0);
    expect((await j(await app.request('/admin/api/providers/alpha/models', authed()))).items.find((m: { id: string }) => m.id === 'chat-1').enabled).toBe(false);
    expect((await app.request('/admin/api/providers/alpha', authed({ method: 'PATCH', body: JSON.stringify({ modelGate: { mode: 'maybe', models: [] } }) }))).status).toBe(400);
    expect(gw.modelGate('alpha')?.mode).toBe('denylist');
    await app.request('/admin/api/providers/alpha', authed({ method: 'PATCH', body: JSON.stringify({ modelGate: null }) }));
    expect((await chat1()).status).toBe(200);
  });

  it('providers, enable/disable, priority, capacity, usage and routing policy', async () => {
    const { app } = await env();
    await addKey(app);
    const prov = await j(await app.request('/admin/api/providers', authed()));
    const alpha = prov.providers.find((p: { id: string }) => p.id === 'alpha');
    expect(alpha.configured).toBe(true);
    expect(alpha.capacity[0].confidence).toBeDefined();
    const patched = await j(await app.request('/admin/api/providers/alpha', authed({ method: 'PATCH', body: JSON.stringify({ enabled: false, priority: 5 }) })));
    expect(patched).toMatchObject({ enabled: false, priority: 5 });
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) }))).status).toBe(503);
    await app.request('/admin/api/providers/alpha', authed({ method: 'PATCH', body: JSON.stringify({ enabled: true }) }));
    expect((await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) }))).status).toBe(200);

    const cap = await j(await app.request('/admin/api/capacity', authed()));
    expect(cap.capacity.some((c: { providerId: string }) => c.providerId === 'alpha')).toBe(true);

    const usage = await j(await app.request('/admin/api/usage?period=day', authed()));
    expect(usage.requests).toBe(2);
    expect(usage.succeeded).toBe(1);
    expect(usage.savedUsd).toBeGreaterThan(0);
    expect(usage.predictionMissRate).toBe(0);

    const pol = await j(await app.request('/admin/api/routing', authed({ method: 'PUT', body: JSON.stringify({ privacy: 'no-train', weights: { headroom: 5 } }) })));
    expect(pol.privacy).toBe('no-train');
    expect(pol.weights.headroom).toBe(5);
    expect(pol.weights.cost).toBe(2);
    expect((await app.request('/admin/api/routing', authed({ method: 'PUT', body: JSON.stringify({ privacy: 'yolo' }) }))).status).toBe(400);
  });

  it('key test returns validation result plus discovered quota; failures are reported', async () => {
    const { app, up } = await env({ behavior: okBehavior(['chat-1'], { 'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': '29', 'x-ratelimit-reset-requests': '20s' }) });
    const { key } = await j(await addKey(app));
    const t = await j(await app.request(`/admin/api/keys/${key.id}/test`, authed({ method: 'POST' })));
    expect(t.ok).toBe(true);
    expect(t.quota.confidence).toBe('reported');
    expect(t.quota.remainingRequests).toBe(29);
    up.setBehavior((call, res) => json(res, 401, { error: { message: 'invalid api key' } }));
    const bad = await j(await app.request(`/admin/api/keys/${key.id}/test`, authed({ method: 'POST' })));
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/invalid api key/);
    expect((await app.request(`/admin/api/keys/${key.id}`, authed({ method: 'DELETE' }))).status).toBe(200);
    expect((await j(await app.request('/admin/api/keys', authed()))).keys).toHaveLength(0);
  });

  it('serves a static UI at / with SPA fallback but keeps API paths reserved', async () => {
    const { app } = await env({ config: { uiDir: join(import.meta.dirname, 'fixtures', 'ui') } });
    const root = await app.request('/');
    expect(root.headers.get('content-type')).toContain('text/html');
    expect(await (await app.request('/some/client/route')).text()).toContain('<html');
    expect((await app.request('/v1/nope', authed())).status).toBe(404);
    expect((await app.request('/admin/api/nope', authed())).status).toBe(404);
    expect((await app.request('/..%2f..%2fpackage.json')).status).not.toBe(500);
    expect(await (await app.request('/%2e%2e/%2e%2e/package.json')).text()).not.toContain('"name"');
  });
});
