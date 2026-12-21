import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, encodeEventStreamFrame, type ProviderSpec } from '../src/index.js';
import { acceptWebSocket, authed, bytes, fakeUpstream, json, makeGateway, okBehavior, PNG, spec, sse, WAV, type FakeBehavior, type FakeUpstream } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const j = (r: Response): Promise<any> => r.json();

async function up(b: FakeBehavior, onUpgrade?: Parameters<typeof fakeUpstream>[1]): Promise<FakeUpstream> {
  const sockets: import('node:net').Socket[] = [];
  const u = await fakeUpstream(b, onUpgrade && ((req, socket) => (sockets.push(socket), onUpgrade(req, socket))));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await u.close();
  });
  return u;
}

async function env(providers: ProviderSpec[], keys: Array<{ providerId: string; secret?: string; fields?: Record<string, string>; baseUrl?: string }>, config: Record<string, unknown> = {}, opts: { workflows?: Record<string, unknown> } = {}) {
  const t = await makeGateway({ providers, config: { routing: { weights: { latency: 0 } }, ...config } });
  cleanups.push(t.cleanup);
  if (opts.workflows) {
    const dir = join(t.dir, 'workflows');
    mkdirSync(dir, { recursive: true });
    for (const [name, tpl] of Object.entries(opts.workflows)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(tpl));
    t.gw.loadProviders();
  }
  for (const k of keys) await t.gw.addKey({ ...k, validate: false });
  return { ...t, app: createApp(t.gw) };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => [path, authed({ method: 'POST', body: JSON.stringify(body), headers })] as const;

function multipart(fields: Record<string, string | { data: Uint8Array; name: string; type: string }>): RequestInit {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'string') form.set(k, v);
    else form.set(k, new Blob([v.data as Uint8Array<ArrayBuffer>], { type: v.type }), v.name);
  }
  const init = authed({ method: 'POST', body: form });
  delete (init.headers as Record<string, string>)['content-type'];
  return init;
}

// ───────────────────────────── images ─────────────────────────────

describe('image generation through /v1/images/generations', () => {
  it('OpenAI images API; auto:image picks an image-out model; per-image cost is recorded', async () => {
    const u = await up((call, res) => (call.path.endsWith('/images/generations') ? json(res, 200, { created: 1, data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) : okBehavior()(call, res)));
    const p = spec({ id: 'imgco', baseUrl: `${u.url}/v1`, freeTier: 'none', models: [{ id: 'chat', capabilities: { chat: true }, qualityTier: 3 }, { id: 'img-1', capabilities: {}, tags: ['text-in', 'image-out'], pricing: { unit: 'image', perImage: 0.04 } }] });
    u.setModels(['chat', 'img-1']);
    const { app, store } = await env([p], [{ providerId: 'imgco', secret: 'sk-img-000000000000' }]);
    const r = await app.request(...post('/v1/images/generations', { model: 'auto:image', prompt: 'a cat', size: '1024x1024' }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-model')).toBe('imgco/img-1');
    const body = await j(r);
    expect(body.data[0].b64_json).toBe(Buffer.from(PNG).toString('base64'));
    expect(u.calls.at(-1)!.body).toMatchObject({ model: 'img-1', prompt: 'a cat', size: '1024x1024' });
    const usage = await store.usageSummary(0);
    expect(usage.costUsd).toBeCloseTo(0.04);
  });

  it('response_format=url returns a signed, expiring suprov URL that serves the image', async () => {
    const u = await up((call, res) => json(res, 200, { created: 1, data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }));
    const p = spec({ id: 'imgco', baseUrl: `${u.url}/v1`, models: [{ id: 'img-1', capabilities: {}, tags: ['text-in', 'image-out'] }] });
    u.setModels(['img-1']);
    const { app } = await env([p], [{ providerId: 'imgco', secret: 'sk-img-000000000000' }]);
    const body = await j(await app.request(...post('/v1/images/generations', { prompt: 'a cat', response_format: 'url' }, { host: '127.0.0.1:8787' })));
    const url = new URL(body.data[0].url);
    expect(url.origin).toBe('http://127.0.0.1:8787');
    const img = await app.request(url.pathname + url.search);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    expect((await app.request(url.pathname + url.search.replace(/sig=[^&]+/, 'sig=forged'))).status).toBe(404);
  });

  it('Cloudflare Workers AI: binary image response becomes b64', async () => {
    const u = await up((call, res) => (call.path.includes('/ai/run/') ? bytes(res, 200, PNG, 'image/png') : okBehavior()(call, res)));
    const cf = spec({ id: 'cf', apiStyle: 'cloudflare', baseUrl: `${u.url}/client/v4/accounts/{accountId}/ai/v1`, auth: { type: 'bearer', extraFields: [{ name: 'accountId', required: true }] }, models: [{ id: '@cf/black-forest-labs/flux-1-schnell', capabilities: {}, tags: ['text-in', 'image-out'] }] });
    u.setModels(['@cf/black-forest-labs/flux-1-schnell']);
    const { app } = await env([cf], [{ providerId: 'cf', secret: 'cf-token-xxxxxxxxxxxx', fields: { accountId: 'acc1' } }]);
    const r = await app.request(...post('/v1/images/generations', { model: 'auto:image', prompt: 'a fox', size: '512x512', steps: 4 }));
    expect(r.status).toBe(200);
    expect((await j(r)).data[0].b64_json).toBe(Buffer.from(PNG).toString('base64'));
    expect(u.calls.at(-1)!.path).toBe('/client/v4/accounts/acc1/ai/run/@cf/black-forest-labs/flux-1-schnell');
    expect(u.calls.at(-1)!.body).toMatchObject({ prompt: 'a fox', width: 512, height: 512, num_steps: 4 });
  });

  it('Replicate: prediction create + poll (AsyncJob protocol), outputs downloaded', async () => {
    let polls = 0;
    const u: FakeUpstream = await up((call, res) => {
      if (call.method === 'POST' && call.path.endsWith('/predictions')) return json(res, 201, { id: 'p1', status: 'starting', urls: { get: `${u.url}/v1/predictions/p1` } });
      if (call.path === '/v1/predictions/p1') return json(res, 200, ++polls < 2 ? { status: 'processing' } : { status: 'succeeded', output: [`${u.url}/files/out.png`] });
      if (call.path === '/files/out.png') return bytes(res, 200, PNG, 'image/png');
      json(res, 404, {});
    });
    const rep = spec({ id: 'rep', apiStyle: 'replicate', baseUrl: `${u.url}/v1`, freeTier: 'trial', models: [{ id: 'owner/flux', capabilities: {}, tags: ['text-in', 'image-out'] }] });
    const { app } = await env([rep], [{ providerId: 'rep', secret: 'r8_test_value_0000', fields: { models: 'owner/flux' } }], { gate: { allowPrivateUrls: true } });
    u.calls.length = 0; // drop the key's model-discovery call
    const r = await app.request(...post('/v1/images/generations', { model: 'rep/owner/flux', prompt: 'x' }));
    expect(r.status).toBe(200);
    expect((await j(r)).data[0].b64_json).toBe(Buffer.from(PNG).toString('base64'));
    expect(u.calls[0].path).toBe('/v1/models/owner/flux/predictions');
    expect(polls).toBe(2);
  });

  it('image edits: multipart upload is sniffed; non-images are refused before any upstream call', async () => {
    const u = await up((call, res) => json(res, 200, { created: 1, data: [{ b64_json: 'AAAA' }] }));
    const p = spec({ id: 'imgco', baseUrl: `${u.url}/v1`, models: [{ id: 'edit-1', capabilities: {}, tags: ['text-in', 'image-in', 'image-out', 'image-edit'] }] });
    u.setModels(['edit-1']);
    const { app } = await env([p], [{ providerId: 'imgco', secret: 'sk-img-000000000000' }]);
    u.calls.length = 0; // drop the key's model-discovery call
    const ok = await app.request('/v1/images/edits', multipart({ prompt: 'make it blue', image: { data: PNG, name: 'a.png', type: 'image/png' } }));
    expect(ok.status).toBe(200);
    expect(u.calls.at(-1)!.path).toBe('/v1/images/edits');
    const bad = await app.request('/v1/images/edits', multipart({ prompt: 'x', image: { data: new TextEncoder().encode('<script>'), name: 'a.png', type: 'image/png' } }));
    expect(bad.status).toBe(415);
    expect(u.calls).toHaveLength(1);
  });
});

// ───────────────────────────── ComfyUI ─────────────────────────────

const TXT2IMG = {
  description: 'SDXL text to image',
  tags: ['text-in', 'image-out'],
  params: { prompt: { node: '6', field: 'text' }, negative_prompt: { node: '7', field: 'text' }, seed: { node: '3', field: 'seed' }, width: { node: '5', field: 'width' }, height: { node: '5', field: 'height' }, steps: { node: '3', field: 'steps' } },
  defaults: { steps: 20 },
  workflow: {
    '3': { class_type: 'KSampler', inputs: { seed: 0, steps: 20 } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '9': { class_type: 'SaveImage', inputs: {} },
  },
};
const I2V = {
  tags: ['image-in', 'text-in', 'video-out', 'img2img'],
  params: { prompt: { node: '6', field: 'text' }, image: { node: '10', field: 'image' } },
  workflow: { '6': { class_type: 'CLIPTextEncode', inputs: { text: '' } }, '10': { class_type: 'LoadImage', inputs: { image: '' } }, '20': { class_type: 'SaveVideo', inputs: {} } },
};

function fakeComfy(opts: { queue?: { running: number; pending: number }; video?: boolean } = {}) {
  const prompts: any[] = [];
  const sockets: Array<ReturnType<typeof acceptWebSocket>> = [];
  const uploads: string[] = [];
  const behavior: FakeBehavior = (call, res) => {
    if (call.path === '/queue') return json(res, 200, { queue_running: Array(opts.queue?.running ?? 0).fill([]), queue_pending: Array(opts.queue?.pending ?? 0).fill([]) });
    if (call.path === '/upload/image') {
      uploads.push(call.raw.toString('latin1').match(/filename="([^"]+)"/)?.[1] ?? '');
      return json(res, 200, { name: 'in.png', subfolder: '', type: 'input' });
    }
    if (call.path === '/prompt') {
      prompts.push(call.body);
      const id = `pid-${prompts.length}`;
      json(res, 200, { prompt_id: id, number: prompts.length, node_errors: {} });
      setTimeout(() => {
        for (const s of sockets) {
          s.send({ type: 'progress', data: { value: 1, max: 2, prompt_id: id } });
          s.send({ type: 'executed', data: { node: '9', prompt_id: id } });
          s.send({ type: 'executing', data: { node: null, prompt_id: id } });
        }
      }, 20);
      return;
    }
    if (call.path.startsWith('/history/')) {
      const id = call.path.split('/').pop()!;
      const out = opts.video ? { '20': { gifs: [{ filename: 'clip.mp4', subfolder: 'video', type: 'output' }] } } : { '9': { images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }] } };
      return json(res, 200, { [id]: { status: { status_str: 'success', completed: true }, outputs: out } });
    }
    if (call.path === '/view') {
      return call.query.get('filename')!.endsWith('.mp4') ? bytes(res, 200, new Uint8Array([0, 0, 0, 0x18, ...Buffer.from('ftypmp42')]), 'video/mp4') : bytes(res, 200, PNG, 'image/png');
    }
    json(res, 404, {});
  };
  const onUpgrade = (req: import('node:http').IncomingMessage, socket: import('node:net').Socket) => sockets.push(acceptWebSocket(req, socket));
  return { behavior, onUpgrade, prompts, sockets, uploads };
}

const comfySpec = (): ProviderSpec => spec({ id: 'comfy', apiStyle: 'comfyui', baseUrl: 'http://127.0.0.1:8188', freeTier: 'self-host', auth: { type: 'none' }, limits: { concurrency: 2 }, probe: { type: 'queue' }, models: [] });

describe('ComfyUI workflow engine', () => {
  it('templates become models with their tags; auto:image runs prompt → ws → history → view', async () => {
    const c = fakeComfy();
    const u = await up(c.behavior, c.onUpgrade);
    const { app } = await env([comfySpec()], [{ providerId: 'comfy', baseUrl: u.url }], {}, { workflows: { 'sdxl-txt2img': TXT2IMG } });
    const models = await j(await app.request('/v1/models?tags=image-out', authed()));
    const m = models.data.find((x: { id: string }) => x.id === 'comfy/sdxl-txt2img');
    expect(m.tags).toEqual(expect.arrayContaining(['image-out', 'local', 'private', 'free']));

    const r = await app.request(...post('/v1/images/generations', { model: 'auto:image', prompt: 'a lighthouse', negative_prompt: 'blurry', size: '768x512', seed: 42 }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-suprov-model')).toBe('comfy/sdxl-txt2img');
    expect((await j(r)).data[0].b64_json).toBe(Buffer.from(PNG).toString('base64'));
    const graph = c.prompts[0].prompt;
    expect(c.prompts[0].client_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(graph['6'].inputs.text).toBe('a lighthouse');
    expect(graph['7'].inputs.text).toBe('blurry');
    expect(graph['3'].inputs).toMatchObject({ seed: 42, steps: 20 });
    expect(graph['5'].inputs).toMatchObject({ width: 768, height: 512 });
    expect(c.sockets.length).toBe(1);
    // Completion came over the websocket: history is read once (outputs), never polled repeatedly.
    expect(u.calls.filter((x) => x.path.startsWith('/history/'))).toHaveLength(1);
  });

  it('queue depth from /queue drives capacity: a full queue is skipped without submitting', async () => {
    const c = fakeComfy({ queue: { running: 1, pending: 1 } });
    const u = await up(c.behavior, c.onUpgrade);
    const { gw, app } = await env([comfySpec()], [{ providerId: 'comfy', baseUrl: u.url }], {}, { workflows: { 'sdxl-txt2img': TXT2IMG } });
    const key = gw.allKeys().find((k) => k.providerId === 'comfy')!;
    await gw.probe({ provider: gw.getProvider('comfy')!, key });
    expect(gw.capacity.keyHeadroom(gw.getProvider('comfy')!, key)).toMatchObject({ remainingRequests: 0, headroomRatio: 0 });
    const r = await app.request(...post('/v1/images/generations', { model: 'auto:image', prompt: 'x' }));
    expect(r.status).toBe(503);
    expect((await j(r)).error.code).toBe('no_capacity');
    expect(c.prompts).toHaveLength(0);
  });

  it('/v1/workflows/run: video outputs (i2v) with an uploaded input image, async + status polling', async () => {
    const c = fakeComfy({ video: true });
    const u = await up(c.behavior, c.onUpgrade);
    const { app } = await env([comfySpec()], [{ providerId: 'comfy', baseUrl: u.url }], {}, { workflows: { 'wan-i2v': I2V } });
    const image = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    const started = await app.request(...post('/v1/workflows/run', { model: 'comfy/wan-i2v', inputs: { prompt: 'waves' }, image, wait: false }));
    expect(started.status).toBe(202);
    const run = await j(started);
    expect(run.status).toBe('running');
    let status: any;
    for (let i = 0; i < 50; i++) {
      status = await j(await app.request(`/v1/workflows/runs/${run.id}`, authed()));
      if (status.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(status.status).toBe('succeeded');
    expect(status.artifacts[0]).toMatchObject({ kind: 'video', mime: 'video/mp4', filename: 'clip.mp4' });
    expect(c.prompts[0].prompt['10'].inputs.image).toBe('in.png');
    expect(c.prompts[0].prompt['6'].inputs.text).toBe('waves');
    expect(c.uploads[0]).toMatch(/^suprov-.*\.png$/);
    const art = new URL(status.artifacts[0].url);
    expect((await app.request(art.pathname + art.search)).headers.get('content-type')).toBe('video/mp4');
  });

  it('refuses caller-supplied workflow graphs by default and undeclared template parameters', async () => {
    const c = fakeComfy();
    const u = await up(c.behavior, c.onUpgrade);
    const { app } = await env([comfySpec()], [{ providerId: 'comfy', baseUrl: u.url }], {}, { workflows: { 'sdxl-txt2img': TXT2IMG } });
    const custom = await app.request(...post('/v1/workflows/run', { model: 'comfy/sdxl-txt2img', workflow: { '1': { class_type: 'ExecuteArbitraryPython', inputs: {} } } }));
    expect(custom.status).toBe(403);
    expect((await j(custom)).error.code).toBe('custom_workflow_forbidden');
    const undeclared = await app.request(...post('/v1/workflows/run', { model: 'comfy/sdxl-txt2img', inputs: { ckpt_name: '../../etc' } }));
    expect(undeclared.status).toBe(400);
    expect(c.prompts).toHaveLength(0);
  });
});

// ───────────────────────────── transcription ─────────────────────────────

describe('audio transcription through /v1/audio/transcriptions', () => {
  it('Deepgram: raw audio to /listen with Token auth; per-second cost from reported duration', async () => {
    const u = await up((call, res) => json(res, 200, { metadata: { duration: 12.5 }, results: { channels: [{ detected_language: 'en', alternatives: [{ transcript: 'hello world' }] }] } }));
    const dg = spec({ id: 'dg', apiStyle: 'deepgram', baseUrl: `${u.url}/v1`, freeTier: 'trial', auth: { type: 'header', header: 'Authorization', scheme: 'Token' }, models: [{ id: 'nova-3', capabilities: { audio: true }, pricing: { unit: 'second', perSecond: 0.0001 } }] });
    u.setModels(['nova-3']);
    const { app, store } = await env([dg], [{ providerId: 'dg', secret: 'dg-secret-value-0000' }]);
    const r = await app.request('/v1/audio/transcriptions', multipart({ model: 'auto:transcribe', file: { data: WAV, name: 'a.wav', type: 'audio/wav' } }));
    expect(r.status).toBe(200);
    expect(await j(r)).toEqual({ text: 'hello world' });
    const call = u.calls.at(-1)!;
    expect(call.path).toBe('/v1/listen');
    expect(call.query.get('model')).toBe('nova-3');
    expect(call.headers.authorization).toBe('Token dg-secret-value-0000');
    expect(call.headers['content-type']).toBe('audio/wav');
    expect(call.raw.subarray(0, 4).toString()).toBe('RIFF');
    expect((await store.usageSummary(0)).costUsd).toBeCloseTo(0.00125);
  });

  it('AssemblyAI: upload + transcript job polled to completion; text response format', async () => {
    let polls = 0;
    const u = await up((call, res) => {
      if (call.path === '/v2/upload') return json(res, 200, { upload_url: 'https://cdn.example/audio/1' });
      if (call.path === '/v2/transcript' && call.method === 'POST') return json(res, 200, { id: 't1', status: 'queued' });
      if (call.path === '/v2/transcript/t1') return json(res, 200, ++polls < 2 ? { id: 't1', status: 'processing' } : { id: 't1', status: 'completed', text: 'namaste', audio_duration: 3 });
      json(res, 404, {});
    });
    const aai = spec({ id: 'aai', apiStyle: 'assemblyai', baseUrl: `${u.url}/v2`, freeTier: 'trial', auth: { type: 'header', header: 'Authorization' }, models: [{ id: 'universal-2', capabilities: { audio: true } }] });
    const { app } = await env([aai], [{ providerId: 'aai', secret: 'aai-secret-value-000', fields: { models: 'universal-2' } }]);
    u.calls.length = 0; // drop the key's model-discovery call
    const r = await app.request('/v1/audio/transcriptions', multipart({ model: 'aai/universal-2', response_format: 'text', file: { data: WAV, name: 'a.wav', type: 'audio/wav' } }));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('namaste');
    expect(u.calls[0].headers.authorization).toBe('aai-secret-value-000');
    expect(u.calls[1].body).toMatchObject({ audio_url: 'https://cdn.example/audio/1', speech_model: 'universal-2' });
    expect(polls).toBe(2);
  });

  it('refuses non-audio uploads', async () => {
    const u = await up((call, res) => json(res, 200, {}));
    const dg = spec({ id: 'dg', apiStyle: 'deepgram', baseUrl: `${u.url}/v1`, auth: { type: 'header', header: 'Authorization', scheme: 'Token' }, models: [{ id: 'nova-3', capabilities: { audio: true } }] });
    u.setModels(['nova-3']);
    const { app } = await env([dg], [{ providerId: 'dg', secret: 'dg-secret-value-0000' }]);
    u.calls.length = 0; // drop the key's model-discovery call
    const r = await app.request('/v1/audio/transcriptions', multipart({ file: { data: PNG, name: 'a.wav', type: 'audio/wav' } }));
    expect(r.status).toBe(415);
    expect(u.calls).toHaveLength(0);
  });
});

// ───────────────────────────── pending providers ─────────────────────────────

describe('Bedrock, Vertex and watsonx protocol compositions', () => {
  it('Bedrock Converse: SigV4-signed, tools mapped, stream decoded from event-stream', async () => {
    const frame = (type: string, payload: unknown) => encodeEventStreamFrame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, JSON.stringify(payload));
    const u = await up((call, res) => {
      if (call.path.endsWith('/converse'))
        return json(res, 200, { output: { message: { role: 'assistant', content: [{ text: 'hi' }, { toolUse: { toolUseId: 'tu1', name: 'f', input: { a: 1 } } }] } }, stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
      if (call.path.endsWith('/converse-stream')) {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        for (const f of [frame('messageStart', { role: 'assistant' }), frame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'He' } }), frame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'y' } }), frame('messageStop', { stopReason: 'end_turn' }), frame('metadata', { usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } })]) res.write(Buffer.from(f));
        res.end();
        return;
      }
      json(res, 404, {});
    });
    const br = spec({
      id: 'br',
      apiStyle: 'bedrock',
      baseUrl: `${u.url}/{region}`,
      freeTier: 'trial',
      auth: { type: 'header', header: 'authorization', extraFields: [{ name: 'region', required: true }, { name: 'accessKeyId', required: true }] },
      models: [{ id: 'anthropic.claude-x-v1:0', capabilities: { chat: true, tools: true }, qualityTier: 3 }],
      quirks: { urls: { models: `${u.url}/foundation-models` } },
    });
    u.setModels(['anthropic.claude-x-v1:0']);
    const { app } = await env([br], [{ providerId: 'br', secret: 'aws-secret-access-key', fields: { region: 'us-east-1', accessKeyId: 'AKIDTEST' } }]);
    u.calls.length = 0; // drop the key's model-discovery call
    const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];
    const r = await app.request(...post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], tools, tool_choice: 'auto' }));
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.choices[0].message.tool_calls[0]).toEqual({ id: 'tu1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } });
    expect(body.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
    const call = u.calls[0];
    expect(call.path).toBe('/us-east-1/model/anthropic.claude-x-v1%3A0/converse');
    expect(call.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=[a-z;-]+, Signature=[0-9a-f]{64}$/);
    expect(JSON.stringify(call.headers)).not.toContain('aws-secret-access-key');
    expect(call.body).toMatchObject({ system: [{ text: 'sys' }], toolConfig: { tools: [{ toolSpec: { name: 'f' } }], toolChoice: { auto: {} } } });

    const s = await app.request(...post('/v1/chat/completions', { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const chunks = (await s.text()).split('\n\n').filter((e) => e && !e.includes('[DONE]')).map((e) => JSON.parse(e.replace(/^data: /, '')));
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Hey');
    expect(chunks.at(-1).usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  });

  it('Vertex AI: service-account token exchange + Gemini native mapping with project/region endpoints', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const u: FakeUpstream = await up((call, res) => {
      if (call.path === '/token') return json(res, 200, { access_token: 'ya29.vertex', expires_in: 3600 });
      if (call.path.endsWith(':generateContent')) return json(res, 200, { candidates: [{ content: { parts: [{ text: 'bonjour' }, { functionCall: { name: 'f', args: { x: 1 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } });
      json(res, 404, {});
    });
    const sa = JSON.stringify({ client_email: 'svc@p.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), token_uri: `${u.url}/token` });
    const vx = spec({ id: 'vx', apiStyle: 'vertex', baseUrl: `${u.url}/v1/projects/{project}/locations/{region}`, freeTier: 'trial', auth: { type: 'bearer', extraFields: [{ name: 'project', required: true }, { name: 'region', required: true }] }, models: [{ id: 'gemini-x', capabilities: { chat: true, tools: true } }] });
    u.setModels(['gemini-x']);
    const { app } = await env([vx], [{ providerId: 'vx', secret: sa, fields: { project: 'my-proj', region: 'us-central1' } }]);
    const r = await app.request(...post('/v1/chat/completions', { model: 'vx/gemini-x', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }));
    expect(r.status).toBe(200);
    const body = await j(r);
    expect(body.choices[0].message.content).toBe('bonjour');
    expect(body.choices[0].message.tool_calls[0].function).toEqual({ name: 'f', arguments: '{"x":1}' });
    expect(body.choices[0].finish_reason).toBe('tool_calls');
    const call = u.calls.find((c) => c.path.endsWith(':generateContent'))!;
    expect(call.path).toBe('/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-x:generateContent');
    expect(call.headers.authorization).toBe('Bearer ya29.vertex');
    expect(call.body).toMatchObject({ systemInstruction: { parts: [{ text: 's' }] }, contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [{ functionDeclarations: [{ name: 'f' }] }] });
  });

  it('watsonx: IAM token exchange, version query, model_id + project_id', async () => {
    const u = await up((call, res) => {
      if (call.path === '/identity/token') return json(res, 200, { access_token: 'iam-token', expiration: Math.floor(Date.now() / 1000) + 3600 });
      if (call.path.endsWith('/text/chat')) return json(res, 200, { id: 'w1', object: 'chat.completion', created: 1, model: call.body.model_id, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
      json(res, 404, {});
    });
    const wx = spec({
      id: 'wx',
      apiStyle: 'watsonx',
      baseUrl: `${u.url}/{region}/ml/v1`,
      auth: { type: 'bearer', extraFields: [{ name: 'region', required: true }, { name: 'projectId', required: true }] },
      protocol: { authOptions: { tokenUrl: `${u.url}/identity/token` } },
      models: [{ id: 'ibm/granite', capabilities: { chat: true } }],
    });
    u.setModels(['ibm/granite']);
    const { app } = await env([wx], [{ providerId: 'wx', secret: 'ibm-key', fields: { region: 'us-south', projectId: 'proj-1' } }]);
    for (let i = 0; i < 2; i++) expect((await app.request(...post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }))).status).toBe(200);
    const chats = u.calls.filter((c) => c.path.endsWith('/text/chat'));
    expect(chats[0].path).toBe('/us-south/ml/v1/text/chat');
    expect(chats[0].query.get('version')).toBe('2024-10-08');
    expect(chats[0].body).toMatchObject({ model_id: 'ibm/granite', project_id: 'proj-1' });
    expect(chats[0].body.model).toBeUndefined();
    expect(chats[0].headers.authorization).toBe('Bearer iam-token');
    expect(u.calls.filter((c) => c.path === '/identity/token')).toHaveLength(1);
  });
});

// ───────────────────────────── capability routing + SSRF ─────────────────────────────

describe('capability-tag routing', () => {
  it('x-suprov-require: tools excludes non-tool models; unknown tags are a 400', async () => {
    const u = await up(okBehavior());
    const p = spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [{ id: 'plain', capabilities: { chat: true }, qualityTier: 3 }, { id: 'tooly', capabilities: { chat: true, tools: true }, qualityTier: 1 }] });
    u.setModels(['plain', 'tooly']);
    const { app } = await env([p], [{ providerId: 'alpha', secret: 'sk-alpha-0000000000' }]);
    const msg = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
    expect((await app.request(...post('/v1/chat/completions', msg))).headers.get('x-suprov-model')).toBe('alpha/plain');
    expect((await app.request(...post('/v1/chat/completions', msg, { 'x-suprov-require': 'tools' }))).headers.get('x-suprov-model')).toBe('alpha/tooly');
    expect((await app.request(...post('/v1/chat/completions', msg, { 'x-suprov-require': 'telepathy' }))).status).toBe(400);
  });

  it('auto:image never picks a chat model; virtual models are declarative and extensible from config', async () => {
    const u = await up(okBehavior());
    const p = spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [{ id: 'chat', capabilities: { chat: true, vision: true }, qualityTier: 3 }, { id: 'tiny', capabilities: { chat: true }, qualityTier: 1 }] });
    u.setModels(['chat', 'tiny']);
    const { app } = await env([p], [{ providerId: 'alpha', secret: 'sk-alpha-0000000000' }], { virtualModels: [{ id: 'auto:cheap-vision', description: 'vision on a budget', kinds: ['chat', 'chat-stream'], require: ['vision'] }] });
    const img = await app.request(...post('/v1/images/generations', { model: 'auto:image', prompt: 'x' }));
    expect(img.status).toBe(503);
    expect((await app.request(...post('/v1/chat/completions', { model: 'auto:vision', messages: [{ role: 'user', content: 'hi' }] }))).headers.get('x-suprov-model')).toBe('alpha/chat');
    expect((await app.request(...post('/v1/chat/completions', { model: 'auto:cheap-vision', messages: [{ role: 'user', content: 'hi' }] }))).headers.get('x-suprov-model')).toBe('alpha/chat');
    const ids = (await j(await app.request('/v1/models', authed()))).data.map((m: { id: string }) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['auto:image', 'auto:vision', 'auto:transcribe', 'auto:tts', 'auto:cheap-vision']));
  });
});

describe('SSRF protection for caller-supplied URLs', () => {
  it('refuses chat image URLs that point at private or metadata addresses', async () => {
    const u = await up(okBehavior());
    const p = spec({ id: 'alpha', baseUrl: `${u.url}/v1`, models: [{ id: 'v', capabilities: { chat: true, vision: true } }] });
    u.setModels(['v']);
    const { app } = await env([p], [{ providerId: 'alpha', secret: 'sk-alpha-0000000000' }]);
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8188/view?filename=x', 'http://10.0.0.5/a.png']) {
      const r = await app.request(...post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'what' }, { type: 'image_url', image_url: { url } }] }] }));
      expect(r.status, url).toBe(400);
      expect((await j(r)).error.code).toBe('url_not_allowed');
    }
    expect(u.chatCalls()).toHaveLength(0);
  });

  it('only http(s) base URLs are accepted for keys', async () => {
    const { app } = await env([comfySpec()], []);
    const r = await app.request(...post('/admin/api/keys', { providerId: 'comfy', baseUrl: 'file:///etc/passwd' }));
    expect(r.status).toBe(400);
  });
});

describe('sse helper', () => {
  it('is available for fake servers', () => expect(typeof sse).toBe('function'));
});
