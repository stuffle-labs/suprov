import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { builtinProvidersDir, loadCatalogue, parseProviderYaml } from '../src/index.js';

const dir = builtinProvidersDir();
const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));

describe('provider catalogue', () => {
  it('ships one file per provider', () => {
    expect(files.length).toBeGreaterThanOrEqual(55);
  });

  it.each(files)('%s validates against the schema and id matches filename', (f) => {
    const spec = parseProviderYaml(readFileSync(join(dir, f), 'utf8'), f);
    expect(spec.id).toBe(f.replace(/\.yaml$/, ''));
    expect(spec.status).not.toBe('retired');
  });

  it('loads with no issues and excludes retired providers', () => {
    const { providers, issues } = loadCatalogue({ dirs: [dir] });
    expect(issues).toEqual([]);
    expect(providers.has('github-models')).toBe(false);
    expect(providers.get('openrouter')?.probe.parser).toBe('openrouter-key');
    expect(providers.get('google-ai-studio')?.resetTimezone).toBe('America/Los_Angeles');
    expect(providers.get('deepgram')?.apiStyle).toBe('deepgram');
    expect(providers.get('assemblyai')?.apiStyle).toBe('assemblyai');
    expect(providers.get('comfyui')?.apiStyle).toBe('comfyui');
    expect(providers.get('cloudflare-workers-ai')?.auth.extraFields?.[0].name).toBe('accountId');
  });

  it('user directory overrides built-in entries and can retire them', () => {
    const userDir = join(process.cwd(), '.test-tmp', `user-providers-${process.pid}`);
    mkdirSync(userDir, { recursive: true });
    const groqYaml = readFileSync(join(dir, 'groq.yaml'), 'utf8').replace(/^limits:\n/m, 'limits:\n  rpd: 14400\n');
    writeFileSync(join(userDir, 'groq.yaml'), groqYaml);
    writeFileSync(join(userDir, 'cerebras.yaml'), readFileSync(join(dir, 'cerebras.yaml'), 'utf8').replace(/^status: .*$/m, 'status: retired'));
    try {
      const { providers } = loadCatalogue({ dirs: [dir, userDir] });
      expect(providers.get('groq')?.limits.rpd).toBe(14400);
      expect(providers.has('cerebras')).toBe(false);
      expect(providers.size).toBe(files.length - 1);
    } finally {
      rmSync(userDir, { recursive: true, force: true });
    }
  });

  it('rejects base URL placeholders without a matching auth field', () => {
    expect(() =>
      parseProviderYaml(`id: x\ndisplayName: X\nbaseUrl: https://{tenant}.example.com/v1\napiStyle: openai\nauth: {type: bearer}\nfreeTier: none\n`),
    ).toThrow(/placeholder \{tenant\}/);
  });

  it('rejects static model lists: models come from live discovery, the catalogue only carries hints', () => {
    const base = `id: x\ndisplayName: X\nbaseUrl: https://x.example.com/v1\napiStyle: openai\nauth: {type: bearer}\nfreeTier: none\n`;
    expect(() => parseProviderYaml(`${base}models:\n  - id: some-model\n    capabilities: {chat: true}\n`)).toThrow(/models: static model lists are not allowed/);
    expect(() => parseProviderYaml(`${base}discoverModels: true\n`)).toThrow(/discoverModels/);
    expect(parseProviderYaml(`${base}discovery: none\nmodelHints:\n  - match: "*:free"\n    free: true\n`).modelHints).toEqual([{ match: '*:free', free: true }]);
    expect(() => parseProviderYaml(`${base}modelHints:\n  - match: a\n  - match: a\n`)).toThrow(/duplicate hint/);
  });

  it('every hint in the shipped catalogue carries metadata (no bare model names)', () => {
    for (const p of loadCatalogue({ dirs: [dir] }).providers.values()) {
      for (const h of p.modelHints ?? []) expect(Object.keys(h).filter((k) => k !== 'match' && k !== 'source' && k !== 'verifiedAt').length, `${p.id}: ${h.match}`).toBeGreaterThan(0);
    }
  });

  it('every numeric limit, price and policy flag in the shipped catalogue cites a source and date', () => {
    const cited = (o: { source?: unknown; verifiedAt?: string } | undefined, what: string) => {
      expect(o?.source, `${what}: source`).toBeTruthy();
      expect(o?.verifiedAt, `${what}: verifiedAt`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    };
    const numeric = (l: object | undefined) => Object.values(l ?? {}).some((v) => typeof v === 'number');
    for (const p of loadCatalogue({ dirs: [dir] }).providers.values()) {
      if (numeric(p.limits)) cited(p.limits, `${p.id} limits`);
      const { source: _s, verifiedAt: _v, ...flags } = p.policy;
      if (Object.values(flags).some((v) => v !== 'unknown')) cited(p.policy, `${p.id} policy`);
      for (const h of p.modelHints ?? []) if (h.pricing || numeric(h.limits)) cited(h, `${p.id} hint ${h.match}`);
    }
  });

  it('public paths pass the deny-list and secret scan', () => {
    const script = join(import.meta.dirname, '..', '..', '..', 'scripts', 'check-public.mjs');
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
