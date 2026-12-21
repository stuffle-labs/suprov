import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiStyle, loadCatalogue, builtinProvidersDir, OPERATION_KINDS } from '../src/index.js';
import { makeGateway } from './helpers.js';

const SRC = join(import.meta.dirname, '..', 'src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const imports = (file: string) => [...readFileSync(file, 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);

describe('architecture: every route goes through the single gate', () => {
  it('HTTP route modules never import the router, protocols or handlers', () => {
    const http = files(join(SRC, 'server'));
    const forbidden = /(^|\/)dispatch\/(routing\/router|protocol\/(factory|protocol|registry|codecs)|handlers)|gate\/stages\//;
    const offenders = http.flatMap((f) => imports(f).filter((i) => forbidden.test(i) && !/routing\/router\.js$/.test(i) || (forbidden.test(i) && !f.endsWith('render.ts'))).map((i) => `${relative(SRC, f)} → ${i}`));
    // render.ts may import RouterError (an error type) to render rejection details; nothing else.
    expect(offenders.filter((o) => !/render\.ts → \.\.\/dispatch\/routing\/router\.js$/.test(o))).toEqual([]);
  });

  it('HTTP route modules call gw.execute and never gw.router / gw.protocols', () => {
    for (const f of files(join(SRC, 'server'))) {
      const src = readFileSync(f, 'utf8');
      expect(src, relative(SRC, f)).not.toMatch(/\.router\.(execute|plan)\(|\.protocols\.for\(|\.run\('(chat|embeddings|image|workflow)/);
    }
    expect(readFileSync(join(SRC, 'server', 'v1.ts'), 'utf8')).toMatch(/gw\.execute\(/);
  });

  it('the gate has a handler for every operation kind (map lookup, no dispatch chain)', async () => {
    const t = await makeGateway({ providers: [] });
    try {
      const { modalityHandlers } = await import('../src/gate/composition.js');
      const handlers = modalityHandlers({ router: t.gw.router, virtualModels: () => t.gw.virtualModels, artifacts: t.gw.artifacts, edition: t.gw.edition } as never, t.gw.workflowRuns);
      expect([...handlers.keys()].sort()).toEqual([...OPERATION_KINDS].sort());
    } finally {
      await t.cleanup();
    }
  });
});

describe('architecture: strategy over conditionals', () => {
  const src = files(SRC).map((f) => ({ f: relative(SRC, f), text: readFileSync(f, 'utf8') }));

  it('no switch statements anywhere in core src', () => {
    expect(src.filter((s) => /\bswitch\s*\(/.test(s.text)).map((s) => s.f)).toEqual([]);
  });

  it('no branching on provider id, api style or operation kind', () => {
    const re = /(\.id|providerId|apiStyle|op\.kind|ctx\.op\.kind|\bkind)\s*[!=]==?\s*['"`]|['"`]\s*[!=]==?\s*(\w+\.)*(id|providerId|apiStyle|kind)\b/;
    // Discriminated-union narrowing on non-modality kinds is fine: failure kinds, constraint kinds, artifact kinds, parsed targets.
    const allowed = /typeof |(\bkind|\.kind)\s*[!=]==\s*'(not_supported|rate_limit|client|requests|tokens|credits|image|virtual|explicit)'/;
    const hits = src.flatMap((s) => s.text.split('\n').map((l, i) => ({ l, at: `${s.f}:${i + 1}` }))).filter(({ l }) => re.test(l) && !allowed.test(l)).map(({ at, l }) => `${at}: ${l.trim()}`);
    expect(hits).toEqual([]);
  });

  it('no catalogue provider id is used as an identity in core src', () => {
    // Wire-format names (api styles, codec/engine ids) may coincide with provider ids; they are configuration keys.
    const wireFormats = new Set<string>([...ApiStyle.options, ...['openai', 'anthropic', 'gemini', 'cohere', 'bedrock', 'comfyui']]);
    const ids = [...loadCatalogue({ dirs: [builtinProvidersDir()] }).providers.keys()].filter((id) => !wireFormats.has(id));
    const hits: string[] = [];
    for (const s of src) for (const id of ids) if (new RegExp(`['"\`]${id}['"\`/]`).test(s.text)) hits.push(`${s.f}: ${id}`);
    expect(ids.length).toBeGreaterThan(50);
    expect(hits).toEqual([]);
  });
});
