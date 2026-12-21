#!/usr/bin/env node
// Fails if publicly exported paths contain deny-listed names (compared by SHA-256 of each token, so the
// list itself reveals nothing) or anything that looks like a credential.
//
//   node scripts/check-public.mjs [--deny-hash <sha256-prefix>]...
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const PUBLIC_PATHS = ['packages', 'bin', 'suprov', 'providers', 'docs', 'scripts', 'README.md', 'Dockerfile', 'docker-compose.yml', 'package.json', 'vitest.config.ts', '.gitleaks.toml', '.gitignore', '.dockerignore'];
// Internal-only scripts that are never exported (see the export allowlist); they may name internal systems.
const NOT_EXPORTED = new Set(['scripts/export-public.sh', 'scripts/ci-checks.sh']);
const SKIP = new Set(['node_modules', 'dist', '.test-tmp']);

// First 16 hex chars of sha256(lowercase token).
const DENY_HASHES = new Set([
  'fc220ba04645ce08', 'ca5843f210285f12', '6ccce4863b70f258', 'e6f0a1fbb43c8919', '244b8435061420f6',
  'ec4578cc173835bb', '7f754d3dbef2f9c8', '93064b3b96fa9cba', '26a1c4bac010b0bc', '22b91144cd86ad7f',
  '67b7b26de9f67946', '27c55e322ab859e5', 'c1d64b2d4cb30f1b', '774113f725e8622b', '0acbf84757d057b4',
  '424e9661130eeeb0', '86bd33ebf64e01aa', 'f69c2d43afb97eb1',
]);
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) if (args[i] === '--deny-hash' && args[i + 1]) DENY_HASHES.add(args[++i].slice(0, 16));

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9]{32,}/, /\bsk-or-v1-[a-f0-9]{40,}/, /\bsk-ant-[A-Za-z0-9_-]{30,}/, /\bgsk_[A-Za-z0-9]{40,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/, /\bnvapi-[A-Za-z0-9_-]{40,}/, /\bhf_[A-Za-z0-9]{30,}/, /\bghp_[A-Za-z0-9]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

// Shapes of internal identifiers: IdP client ids, in-cluster service hostnames, internal secret paths.
// Built from pieces so this file does not match itself.
const INTERNAL_PATTERNS = [String.raw`\bclient_[0-9a-f]{32}\b`, String.raw`\.s` + String.raw`vc(\.cluster\.local)?\b`, String.raw`\bsecret\/(data\/)?` + 'suprov' + String.raw`\b`].map((src) => new RegExp(src));

const h = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

// The public home is the only place a deny-listed name may appear, and only as this exact repo URL.
const PUBLIC_HOME = new RegExp(`github\\.com/${['stuff', 'le-labs'].join('')}/suprov\\b`, 'gi');

function tokens(line) {
  const out = new Set();
  for (const t of line.toLowerCase().split(/[^a-z0-9-]+/)) {
    if (!t) continue;
    out.add(t);
    for (const part of t.split('-')) if (part) out.add(part);
  }
  return out;
}

const hits = [];
function scan(p) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const e of readdirSync(p)) if (!SKIP.has(e)) scan(join(p, e));
    return;
  }
  const rel = relative(root, p);
  if (NOT_EXPORTED.has(rel)) return;
  readFileSync(p, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      for (const t of tokens(line.replace(PUBLIC_HOME, ''))) if (DENY_HASHES.has(h(t))) hits.push(`${rel}:${i + 1}: deny-listed token`);
      for (const re of SECRET_PATTERNS) if (re.test(line)) hits.push(`${rel}:${i + 1}: possible secret (${re.source.slice(0, 20)}…)`);
      for (const re of INTERNAL_PATTERNS) if (re.test(line)) hits.push(`${rel}:${i + 1}: internal identifier (${re.source})`);
    });
}
for (const p of PUBLIC_PATHS) {
  try {
    scan(join(root, p));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
if (hits.length) {
  console.error(`public check failed (${hits.length} hit(s)):\n` + hits.join('\n'));
  process.exit(1);
}
console.log('public check passed');
