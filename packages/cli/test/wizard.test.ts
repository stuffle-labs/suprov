import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Gateway, SqliteStore, SuprovConfig, type Logger } from '@suprov/core';
import { fakeUpstream, MASTER, spec, type FakeUpstream } from '../../core/test/helpers.js';
import { gatewayBackend } from '../src/wizard/backend.js';
import { linePrompter } from '../src/wizard/prompts.js';
import { ProgressFile, safeCatalogueUrl, type WizardSystem } from '../src/wizard/system.js';
import { runKeyWizard } from '../src/wizard/wizard.js';

const SECRET = 'wizard-test-secret-7f3a9c41d2';
const KEYS_URL = 'https://console.provider.test/keys';

interface Harness {
  gw: Gateway;
  up: FakeUpstream;
  dir: string;
  logs: string[];
  opened: string[];
  cleared: number;
  system: WizardSystem;
}

let h: Harness;

beforeEach(async () => {
  const up = await fakeUpstream();
  const tmp = join(import.meta.dirname, '..', '..', '..', '.test-tmp');
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, 'wizard-'));
  const logs: string[] = [];
  const record = (level: string) => (msg: string, meta?: unknown) => void logs.push(`${level} ${msg} ${JSON.stringify(meta ?? {})}`);
  const logger: Logger = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
  const provider = spec({
    id: 'testprov',
    baseUrl: `${up.url}/v1`,
    keysUrl: KEYS_URL,
    signupUrl: 'https://provider.test/signup',
    auth: { type: 'bearer', extraFields: [{ name: 'accountId', description: 'Account id', required: true }] },
  });
  const config = SuprovConfig.parse({ accessToken: 'spv_test', discoverLocal: false, poller: { enabled: false }, clientRateLimitPerMin: 0 });
  const gw = new Gateway({ config, store: new SqliteStore(join(dir, 'suprov.db')), masterKey: MASTER, home: dir, providers: [provider], logger });
  await gw.init();
  const opened: string[] = [];
  const harness: Harness = { gw, up, dir, logs, opened, cleared: 0, system: undefined as never };
  harness.system = {
    openUrl: async (u) => (opened.push(u), true),
    clearClipboard: async () => (harness.cleared++, true),
    readFile: () => {
      throw new Error('no files in this test');
    },
  };
  h = harness;
});

afterEach(async () => {
  await h.gw.stop().catch(() => {});
  await h.up.close();
  rmSync(h.dir, { recursive: true, force: true });
});

/** Runs the wizard against piped answers (the fake stdin) and returns everything it wrote. */
async function run(answers: string[], opts: Parameters<typeof runKeyWizard>[0] = { providers: ['testprov'] }) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (d) => (out += d.toString()));
  const prompter = linePrompter(stdin, stdout);
  stdin.end(answers.map((a) => a + '\n').join(''));
  const progress = new ProgressFile(join(h.dir, 'wizard-progress.json'));
  const summary = await runKeyWizard(opts, { prompter, backend: gatewayBackend(h.gw), system: h.system, progress });
  prompter.close();
  return { summary, out, progress };
}

describe('suprov keys wizard', () => {
  it('stores a pasted key encrypted and never echoes, logs or passes it on argv', async () => {
    const argvBefore = [...process.argv];
    // go · open browser · accountId · secret
    const { summary, out, progress } = await run(['1', 'y', 'acct-123', SECRET]);

    expect(summary.outcomes).toEqual([expect.objectContaining({ id: 'testprov', status: 'stored', ok: true })]);
    expect(out).not.toContain(SECRET);
    expect(h.logs.join('\n')).not.toContain(SECRET);
    expect(process.argv).toEqual(argvBefore);
    expect(process.argv.join(' ')).not.toContain(SECRET);
    expect(readFileSync(progress.path, 'utf8')).not.toContain(SECRET);
    // The provider saw it only as the credential of the one validation call.
    expect(h.up.calls.length).toBeGreaterThan(0);
    expect(h.up.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(h.up.calls[0].headers.authorization).toBe(`Bearer ${SECRET}`);

    const [key] = await h.gw.listKeysMasked();
    expect(key.fields).toEqual({ accountId: 'acct-123' });
    expect(JSON.stringify(key)).not.toContain(SECRET);
    // The store holds ciphertext, not the key.
    expect(readFileSync(join(h.dir, 'suprov.db')).includes(Buffer.from(SECRET))).toBe(false);
    expect(h.cleared).toBe(1);
  });

  it('opens only the catalogue keys page', async () => {
    await run(['1', 'y', 'acct-1', SECRET]);
    expect(h.opened).toEqual([KEYS_URL]);
  });

  it('skips, then resumes the skipped provider later', async () => {
    const first = await run(['2']);
    expect(first.summary.outcomes).toEqual([{ id: 'testprov', status: 'skipped' }]);
    expect(JSON.parse(readFileSync(first.progress.path, 'utf8')).skipped).toEqual(['testprov']);

    const second = await run(['1', 'n', 'acct-9', SECRET]);
    expect(second.summary.outcomes[0]).toMatchObject({ id: 'testprov', status: 'stored' });
    const third = await run([]);
    expect(third.summary.outcomes).toEqual([{ id: 'testprov', status: 'already' }]);
  });

  it('stops cleanly when input ends (Ctrl+D) and saves progress without secrets', async () => {
    const { summary, progress } = await run(['1', 'n']);
    expect(summary.cancelled).toBe(true);
    expect((await h.gw.listKeysMasked()).length).toBe(0);
    expect(JSON.parse(readFileSync(progress.path, 'utf8'))).toMatchObject({ done: [], skipped: [] });
  });

  it('rejects malformed pasted keys before anything is stored', async () => {
    const { out } = await run(['1', 'n', 'acct-1', 'short', 'has spaces in it', 'x']);
    expect(out).toContain('too short');
    expect(out).toContain('spaces');
    expect((await h.gw.listKeysMasked()).length).toBe(0);
  });

  it('removes a key that fails validation unless the person keeps it', async () => {
    h.up.setBehavior((_c, res) => void res.writeHead(401).end('{"error":{"message":"bad key"}}'));
    const { summary } = await run(['1', 'n', 'acct-1', SECRET, 'n']);
    expect(summary.outcomes[0]).toMatchObject({ id: 'testprov', status: 'failed' });
    expect((await h.gw.listKeysMasked()).length).toBe(0);
  });
});

describe('safeCatalogueUrl', () => {
  const cat = [KEYS_URL, 'http://insecure.provider.test/keys'];
  it('accepts only https URLs that are in the catalogue', () => {
    expect(safeCatalogueUrl(KEYS_URL, cat)).toBe(KEYS_URL);
    expect(safeCatalogueUrl('https://elsewhere.test/keys', cat)).toBeUndefined();
    expect(safeCatalogueUrl('http://insecure.provider.test/keys', cat)).toBeUndefined();
    expect(safeCatalogueUrl('javascript:alert(1)', ['javascript:alert(1)'])).toBeUndefined();
    expect(safeCatalogueUrl('https://user:pw@provider.test/', ['https://user:pw@provider.test/'])).toBeUndefined();
    expect(safeCatalogueUrl(undefined, cat)).toBeUndefined();
  });
});
