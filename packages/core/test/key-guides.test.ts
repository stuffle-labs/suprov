import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildKeyGuides, builtinProvidersDir, guidesDirOf, loadCatalogue, loadKeyGuides, parseKeyGuides, renderKeyGuide, renderKeyGuideIndex, validateGuideField, validatePastedSecret } from '../src/index.js';

const providersDir = builtinProvidersDir();
const docs = join(providersDir, '..', 'docs', 'keys');
const cat = loadCatalogue({ dirs: [providersDir] });
const curated = loadKeyGuides([guidesDirOf(providersDir)]);
const guides = buildKeyGuides(cat.providers.values(), curated.guides);

describe('key guides', () => {
  it('every catalogued provider has a curated guide, and every guide a provider', () => {
    expect(curated.issues).toEqual([]);
    expect([...cat.providers.keys()].filter((id) => !curated.guides.has(id))).toEqual([]);
    expect([...curated.guides.keys()].filter((id) => !cat.providers.has(id))).toEqual([]);
  });

  it('docs/keys is generated and up to date (node scripts/gen-key-guides.mjs)', () => {
    for (const g of guides) {
      const f = join(docs, `${g.id}.md`);
      expect(existsSync(f), f).toBe(true);
      expect(readFileSync(f, 'utf8'), `${g.id}.md is stale`).toBe(renderKeyGuide(g));
    }
    expect(readFileSync(join(docs, 'README.md'), 'utf8')).toBe(renderKeyGuideIndex(guides));
  });

  it('URLs come only from the catalogue: curated text carrying a link is rejected', () => {
    const bad = (steps: string) => `guides:\n  - id: groq\n    goals: [free-chat]\n    minutes: 2\n    steps: ["${steps}"]\n`;
    expect(() => parseKeyGuides(bad('Open https://evil.example/keys'))).toThrow(/must not contain URLs/);
    expect(() => parseKeyGuides(bad('Open www.evil.example'))).toThrow(/must not contain URLs/);
    for (const g of guides) {
      const spec = cat.providers.get(g.id)!;
      expect(g.signupUrl).toBe(spec.signupUrl);
      expect(g.keysUrl).toBe(spec.keysUrl);
      const links = [...renderKeyGuide(g).matchAll(/https?:\/\/[^\s)>]+/g)].map((m) => m[0]);
      expect(links.every((u) => u === spec.signupUrl || u === spec.keysUrl), `${g.id}: ${links.join(' ')}`).toBe(true);
    }
  });

  it('extra fields join the catalogue and validate with the catalogue pattern', () => {
    const cf = guides.find((g) => g.id === 'cloudflare-workers-ai')!;
    const account = cf.fields.find((x) => x.name === 'accountId')!;
    expect(account.required).toBe(true);
    expect(validateGuideField(account, '')).toMatch(/required/);
    expect(validateGuideField(account, 'not-an-id')).toMatch(/doesn’t look right: 32 hex/);
    expect(validateGuideField(account, '0123456789abcdef0123456789abcdef')).toBeUndefined();
    expect(validatePastedSecret('short', false)).toMatch(/too short/);
    expect(validatePastedSecret('abc def ghi jkl', false)).toMatch(/spaces/);
    expect(validatePastedSecret('', true)).toBeUndefined();
  });

  it('ranks by free capacity per minute of effort', () => {
    const scores = guides.map((g) => g.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });
});
