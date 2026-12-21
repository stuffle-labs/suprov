import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard: nothing that ships (public packages, the provider catalogue, the internal image, deploy manifests and
 * scripts) may carry placeholder, sample or dummy values. Test fixtures live under test/ and docs may show
 * examples, so neither is scanned. Paths that are absent (e.g. internal/ and deploy/ in the public export) are skipped.
 */
const root = join(import.meta.dirname, '..', '..', '..');
const SHIPPED = [
  'packages/core/src',
  'packages/cli/src',
  'packages/ui/src',
  'packages/ui/index.html',
  'providers',
  'internal/src',
  'internal/Dockerfile',
  'internal/ops',
  'deploy',
  'scripts',
  'Dockerfile',
  'docker-compose.yml',
];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.test-tmp']);
const SKIP_FILE = /\.test\.tsx?$/;

const PATTERNS: Array<[string, RegExp]> = [
  ['replace-me marker', /REPLACE_/],
  ['change-me value', /change[-_]?me/i],
  ['lorem ipsum', /\blorem\b/i],
  ['unset-until placeholder', /unset[-_]until/i],
  ['not-registered placeholder', /not[-_]registered/i],
  ['dummy value', /\bdummy\b/i],
  ['unfinished-work marker', /\b(TODO|FIXME|XXX)\b/],
  ['example domain', /\bexample\.(com|org|net)\b|\b[a-z0-9-]+\.example\b/i],
  ['unverified claim', /\[(UNVERIFIED|PARTIAL)\b/],
];

function files(p: string): string[] {
  const abs = join(root, p);
  if (!existsSync(abs)) return [];
  if (!statSync(abs).isDirectory()) return [abs];
  return readdirSync(abs).flatMap((e) => (SKIP_DIRS.has(e) || e.startsWith('.') ? [] : files(join(p, e))));
}

describe('no dummy data in shipped code, catalogue or deploy config', () => {
  it('scans a non-trivial set of shipped files', () => {
    expect(SHIPPED.flatMap(files).length).toBeGreaterThan(100);
  });

  it('contains no placeholder, sample or unfinished-work markers', () => {
    const hits: string[] = [];
    for (const f of SHIPPED.flatMap(files).filter((f) => !SKIP_FILE.test(f))) {
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const [what, re] of PATTERNS) if (re.test(line)) hits.push(`${relative(root, f)}:${i + 1}: ${what}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
