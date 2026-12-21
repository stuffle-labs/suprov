import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileMasterKey, loadEdition, loadOrInitConfig } from '../src/index.js';
import { chat, embed, fakeUpstream, makeGateway, okBehavior, spec } from './helpers.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
function tmp() {
  mkdirSync(join(process.cwd(), '.test-tmp'), { recursive: true });
  const d = mkdtempSync(join(process.cwd(), '.test-tmp', 'lc-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

describe('persistence', () => {
  it('capacity, 429 learning and ledger survive restarts', async () => {
    const dir = tmp();
    const p = spec({ id: 'alpha', limits: { rpd: 3 } });
    const clock = { now: Date.UTC(2026, 0, 1, 10) };
    const a = await makeGateway({ providers: [p], dir, clock: () => clock.now });
    await a.gw.addKey({ providerId: 'alpha', secret: 'sk-alpha-0000000000', validate: false });
    const key = a.gw.allKeys()[0];
    a.gw.capacity.recordAttempt(p, key, 'm');
    a.gw.capacity.recordAttempt(p, key, 'm');
    a.gw.capacity.recordRateLimited(p, key, 'm', { 'retry-after': '120' });
    await a.gw.stop();

    const b = await makeGateway({ providers: [p], dir, clock: () => clock.now });
    cleanups.push(b.cleanup);
    const st = b.gw.capacity.state(p, b.gw.allKeys()[0], 'm');
    expect(st.exhaustedUntil).toBe(clock.now + 120_000);
    clock.now += 121_000;
    const after = b.gw.capacity.state(p, b.gw.allKeys()[0], 'm');
    expect(after.exhaustedUntil).toBeUndefined();
    expect(after.remainingRequests).toBeLessThanOrEqual(1);
  });
});

describe('config and secrets files', () => {
  it('first run generates a token and writes config with 0600 permissions', () => {
    const dir = tmp();
    const first = loadOrInitConfig(dir);
    expect(first.created).toBe(true);
    expect(first.config.accessToken).toMatch(/^spv_/);
    expect(first.config.host).toBe('127.0.0.1');
    expect(first.config.port).toBe(8787);
    expect(statSync(first.paths.config).mode & 0o777).toBe(0o600);
    const second = loadOrInitConfig(dir);
    expect(second.created).toBe(false);
    expect(second.config.accessToken).toBe(first.config.accessToken);
  });

  it('file master key is 32 bytes, 0600 and stable', async () => {
    const dir = tmp();
    const f = new FileMasterKey(join(dir, 'master.key'));
    const k1 = await f.get();
    expect(k1.length).toBe(32);
    expect(statSync(join(dir, 'master.key')).mode & 0o777).toBe(0o600);
    expect((await f.get()).equals(k1)).toBe(true);
  });
});

describe('edition loading', () => {
  it('defaults to the public edition', async () => {
    expect((await loadEdition('public')).name).toBe('public');
  });

  it('errors only when a non-public edition is requested but missing', async () => {
    const prev = process.env.SUPROV_EDITION_MODULE;
    process.env.SUPROV_EDITION_MODULE = join(tmp(), 'does-not-exist.js');
    try {
      await expect(loadEdition('internal')).rejects.toThrow();
    } finally {
      if (prev === undefined) delete process.env.SUPROV_EDITION_MODULE;
      else process.env.SUPROV_EDITION_MODULE = prev;
    }
  });

  it('loads a plugin module exporting `edition`', async () => {
    const dir = tmp();
    const file = join(dir, 'edition.mjs');
    writeFileSync(file, `export const edition = { name: 'custom', keySource: () => ({ list: async () => [], listMasked: async () => [] }), auth: () => ({ authenticate: () => ({ ok: true }) }) };`);
    process.env.SUPROV_EDITION_MODULE = file;
    try {
      expect((await loadEdition('internal')).name).toBe('custom');
    } finally {
      delete process.env.SUPROV_EDITION_MODULE;
    }
  });
});

describe('local runtime discovery', () => {
  it('finds an OpenAI-compatible runtime on its port and exposes its models', async () => {
    const up = await fakeUpstream(okBehavior(['llama3.2:3b', 'nomic-embed-text']));
    cleanups.push(up.close);
    const ollama = spec({ id: 'ollama', baseUrl: 'http://localhost:11434/v1', freeTier: 'self-host', auth: { type: 'none' }, models: [], local: { defaultPort: up.port } });
    const lmstudio = spec({ id: 'lm-studio', baseUrl: 'http://localhost:1234/v1', freeTier: 'self-host', auth: { type: 'none' }, models: [], local: { defaultPort: 1 } });
    const t = await makeGateway({ providers: [ollama, lmstudio] });
    cleanups.push(t.cleanup);
    const found = await t.gw.discoverLocal();
    expect(found.map((f) => f.providerId)).toEqual(['ollama']);
    const ids = t.gw.router.listRoutableModels().map((m) => m.id);
    expect(ids).toEqual(['ollama/llama3.2:3b', 'ollama/nomic-embed-text']);
    const o = await chat(t.gw, { model: 'auto:private', messages: [{ role: 'user', content: 'hi' }] });
    expect(o.candidate.provider.id).toBe('ollama');
    expect(o.candidate.model.id).toBe('llama3.2:3b');
    const emb = await embed(t.gw, { model: 'auto:embed', input: 'x' });
    expect(emb.candidate.model.id).toBe('nomic-embed-text');
  });
});
