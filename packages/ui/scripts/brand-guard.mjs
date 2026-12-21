#!/usr/bin/env node
// Fails the UI build if the bundle contains a deny-listed name. The list is not duplicated here: the
// SHA-256 prefixes are read from scripts/check-public.mjs, and every token in dist/ is hashed and compared
// the same way, so neither file contains the words in plaintext.
//
//   node scripts/brand-guard.mjs [distDir]     (also runs automatically at the end of `vite build`)
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const CHECKER = resolve(here, '../../../scripts/check-public.mjs');
const TEXT = /\.(html|js|mjs|css|svg|json|txt|webmanifest|map)$/i;

export function loadDenyHashes(checker = CHECKER) {
  const src = readFileSync(checker, 'utf8');
  const block = src.match(/DENY_HASHES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  if (!block) throw new Error(`brand guard: could not find DENY_HASHES in ${checker}`);
  const hashes = new Set([...block[1].matchAll(/'([0-9a-f]{16})'/g)].map((m) => m[1]));
  if (!hashes.size) throw new Error('brand guard: deny list is empty');
  return hashes;
}

const h = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** Same tokenisation as check-public.mjs, plus camelCase splitting (minified identifiers glue words). */
export function tokens(text) {
  const out = new Set();
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  for (const src of [text, spaced]) {
    for (const t of src.toLowerCase().split(/[^a-z0-9-]+/)) {
      if (!t) continue;
      out.add(t);
      for (const part of t.split('-')) if (part) out.add(part);
    }
  }
  return out;
}

export function scanDir(dir, hashes = loadDenyHashes()) {
  const hits = [];
  const walk = (p) => {
    if (statSync(p).isDirectory()) return readdirSync(p).forEach((e) => walk(join(p, e)));
    if (!TEXT.test(p)) return;
    readFileSync(p, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const t of tokens(line)) if (hashes.has(h(t))) hits.push(`${relative(dir, p)}:${i + 1}: deny-listed token`);
      });
  };
  walk(dir);
  return hits;
}

/** Vite plugin: scans the emitted bundle after it is written and fails the build on a hit. */
export function brandGuard() {
  let outDir = 'dist';
  return {
    name: 'suprov-brand-guard',
    apply: 'build',
    configResolved(cfg) {
      outDir = resolve(cfg.root, cfg.build.outDir);
    },
    closeBundle() {
      const hits = scanDir(outDir);
      if (hits.length) throw new Error(`brand guard failed (${hits.length} hit(s)):\n${hits.join('\n')}`);
      this.info?.('brand guard passed');
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? join(here, '..', 'dist'));
  const hits = scanDir(dir);
  if (hits.length) {
    console.error(`brand guard failed (${hits.length} hit(s)):\n${hits.join('\n')}`);
    process.exit(1);
  }
  console.log(`brand guard passed (${dir})`);
}
