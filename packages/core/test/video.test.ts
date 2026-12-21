import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, createApp, loadCatalogue } from '../src/index.js';
import { authed, fakeUpstream, json, makeGateway, type FakeCall } from './helpers.js';
import type { ServerResponse } from 'node:http';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A fake OpenAI-videos server: one model, jobs that complete on the second poll, cancel, and mp4 content. */
function fakeVideoServer() {
  const jobs = new Map<string, { status: string; polls: number; params: unknown }>();
  let n = 0;
  return (call: FakeCall, res: ServerResponse): void => {
    if (call.path === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'vid-1', object: 'model', capabilities: ['text-to-video', 'image-to-video'] }] });
    if (call.method === 'POST' && call.path === '/v1/videos') {
      const id = `up_${++n}`;
      jobs.set(id, { status: 'queued', polls: 0, params: call.body });
      return json(res, 200, { id, object: 'video', status: 'queued', progress: 0 });
    }
    const m = /^\/v1\/videos\/([^/]+)(\/cancel|\/content)?$/.exec(call.path);
    const job = m && jobs.get(m[1]);
    if (!job) return json(res, 404, { error: { message: 'not found' } });
    if (m![2] === '/cancel') {
      job.status = 'cancelled';
      return json(res, 200, { id: m![1], status: 'cancelled' });
    }
    if (m![2] === '/content') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(Buffer.from('fake-mp4-bytes'));
      return;
    }
    if (job.status !== 'cancelled') job.status = ++job.polls >= 2 ? 'completed' : 'in_progress';
    return json(res, 200, { id: m![1], status: job.status, progress: job.status === 'completed' ? 100 : 40, content_url: `/v1/videos/${m![1]}/content` });
  };
}

async function setup() {
  const u = await fakeUpstream(fakeVideoServer());
  cleanups.push(u.close);
  const p = loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.get('openai-video-server')!;
  const t = await makeGateway({ providers: [p] });
  cleanups.push(t.cleanup);
  const { validation } = await t.gw.addKey({ providerId: 'openai-video-server', baseUrl: `${u.url}/v1` });
  return { u, t, app: createApp(t.gw), validation };
}

describe('video generation (OpenAI videos API)', () => {
  it('discovers video models from the listing and tags them video-out', async () => {
    const { t, validation } = await setup();
    expect(validation).toMatchObject({ ok: true, modelsFound: 1 });
    const routable = t.gw.router.listRoutableModels();
    expect(routable.map((m) => m.id)).toEqual(['openai-video-server/vid-1']);
    expect(routable[0].tags).toContain('video-out');
  });

  it('create → poll → completed: the job id is suprov-issued and the clip is served as a signed suprov URL', async () => {
    const { u, app } = await setup();
    const created = await app.request('/v1/videos', authed({ method: 'POST', body: JSON.stringify({ model: 'auto:video', prompt: 'a calm lake', size: '832x480', seconds: 2 }) }));
    expect(created.status).toBe(200);
    const job = (await created.json()) as any;
    expect(job.id).toMatch(/^video_/);
    expect(job).toMatchObject({ object: 'video', status: 'queued', model: 'openai-video-server/vid-1' });
    expect(JSON.stringify(job)).not.toContain('up_1');
    expect(u.calls.find((c) => c.method === 'POST' && c.path === '/v1/videos')!.body).toEqual({ model: 'vid-1', prompt: 'a calm lake', size: '832x480', seconds: 2 });

    const first = (await (await app.request(`/v1/videos/${job.id}`, authed())).json()) as any;
    expect(first).toMatchObject({ id: job.id, status: 'in_progress', progress: 40 });
    const second = (await (await app.request(`/v1/videos/${job.id}`, authed())).json()) as any;
    expect(second).toMatchObject({ id: job.id, status: 'completed' });
    expect(second.content_url).toMatch(/\/artifacts\//);
    const clip = await app.request(new URL(second.content_url).pathname + new URL(second.content_url).search);
    expect(clip.status).toBe(200);
    expect(clip.headers.get('content-type')).toContain('video/mp4');
    expect(Buffer.from(await clip.arrayBuffer()).toString()).toBe('fake-mp4-bytes');

    // A finished job is not polled again.
    const before = u.calls.length;
    await app.request(`/v1/videos/${job.id}`, authed());
    expect(u.calls.length).toBe(before);
  });

  it('cancel goes to the same upstream job; unknown ids are 404', async () => {
    const { u, app } = await setup();
    const job = (await (await app.request('/v1/videos', authed({ method: 'POST', body: JSON.stringify({ model: 'openai-video-server/vid-1', prompt: 'x' }) }))).json()) as any;
    const cancelled = await app.request(`/v1/videos/${job.id}/cancel`, authed({ method: 'POST' }));
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as any).status).toBe('cancelled');
    expect(u.calls.some((c) => c.method === 'POST' && c.path === '/v1/videos/up_1/cancel')).toBe(true);
    expect((await app.request('/v1/videos/video_nope', authed())).status).toBe(404);
    expect((await app.request('/v1/videos/video_nope/cancel', authed({ method: 'POST' }))).status).toBe(404);
  });

  it('refuses unknown request fields (typed parameters only, never workflow graphs or URLs)', async () => {
    const { u, app } = await setup();
    const r = await app.request('/v1/videos', authed({ method: 'POST', body: JSON.stringify({ model: 'auto:video', prompt: 'x', workflow: { '1': { class_type: 'Exec' } } }) }));
    expect(r.status).toBe(400);
    const r2 = await app.request('/v1/videos', authed({ method: 'POST', body: JSON.stringify({ model: 'auto:video', prompt: 'x', callback_url: 'http://169.254.169.254/' }) }));
    expect(r2.status).toBe(400);
    expect(u.calls.some((c) => c.method === 'POST' && c.path === '/v1/videos')).toBe(false);
  });

  it('chat-only providers are never video candidates', async () => {
    const { app } = await setup();
    const r = await app.request('/v1/chat/completions', authed({ method: 'POST', body: JSON.stringify({ model: 'openai-video-server/vid-1', messages: [{ role: 'user', content: 'hi' }] }) }));
    expect(r.status).toBeGreaterThanOrEqual(400);
  });
});
