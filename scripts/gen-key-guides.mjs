#!/usr/bin/env node
// Regenerates docs/keys/<provider>.md and docs/keys/README.md from providers/*.yaml + providers/guides/*.yaml.
//
//   node scripts/gen-key-guides.mjs           write the guides
//   node scripts/gen-key-guides.mjs --check   fail if any guide is missing or stale (CI)
//
// Builds packages/core incrementally (tsc -b) and renders with its guide model, so docs and the wizard agree.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
execFileSync(process.execPath, [tsc, '-b', join(root, 'packages', 'core')], { stdio: 'inherit' });
const { loadCatalogue } = await import('../packages/core/dist/catalogue/loader.js');
const { buildKeyGuides, guidesDirOf, loadKeyGuides } = await import('../packages/core/dist/catalogue/key-guides.js');
const { renderKeyGuide, renderKeyGuideIndex } = await import('../packages/core/dist/catalogue/key-guides-md.js');
const EXTRA_DOCS = new Set(['browser-assistant.md', 'SKILL.md']);

const providersDir = join(root, 'providers');
const outDir = join(root, 'docs', 'keys');
const check = process.argv.includes('--check');

const cat = loadCatalogue({ dirs: [providersDir], strict: true });
const curated = loadKeyGuides([guidesDirOf(providersDir)]);
const problems = curated.issues.map((i) => `${i.file}: ${i.message}`);
for (const id of curated.guides.keys()) if (!cat.providers.has(id)) problems.push(`providers/guides: guide ${id} has no provider file`);
const guides = buildKeyGuides(cat.providers.values(), curated.guides);
for (const g of guides) if (!g.curated) problems.push(`providers/guides: ${g.id} has no curated guide`);

const files = new Map(guides.map((g) => [`${g.id}.md`, renderKeyGuide(g)]));
files.set('README.md', renderKeyGuideIndex(guides));

if (check) {
  for (const [f, body] of files) {
    const p = join(outDir, f);
    if (!existsSync(p)) problems.push(`docs/keys/${f} is missing`);
    else if (readFileSync(p, 'utf8') !== body) problems.push(`docs/keys/${f} is stale`);
  }
  const keep = new Set([...files.keys(), ...EXTRA_DOCS]);
  for (const f of existsSync(outDir) ? readdirSync(outDir) : []) if (!keep.has(f)) problems.push(`docs/keys/${f} has no provider`);
  if (problems.length) {
    console.error(`key guides check failed:\n  ${problems.join('\n  ')}\nRun: node scripts/gen-key-guides.mjs`);
    process.exit(1);
  }
  console.log(`key guides up to date (${guides.length} providers)`);
} else {
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  for (const f of readdirSync(outDir)) if (f.endsWith('.md') && !files.has(f) && !EXTRA_DOCS.has(f)) rmSync(join(outDir, f));
  for (const [f, body] of files) writeFileSync(join(outDir, f), body);
  console.log(`wrote ${guides.length} provider guides and docs/keys/README.md`);
}
