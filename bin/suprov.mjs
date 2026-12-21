#!/usr/bin/env node
// Runs the suprov CLI from a clone, with no global install or `npm link`:
//   ./suprov <cmd>   ·   npm run suprov -- <cmd>   ·   npx suprov <cmd> (inside the clone)
// Builds the core and CLI packages first when their output is missing (a fresh clone after `npm install`).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'packages', 'cli', 'dist', 'index.js');
const core = join(root, 'packages', 'core', 'dist', 'index.js');

if (!existsSync(cli) || !existsSync(core)) {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) {
    process.stderr.write('suprov: dependencies are missing. Run `npm install` in the suprov folder first.\n');
    process.exit(1);
  }
  process.stderr.write('suprov: first run, building the CLI (about 20 s)…\n');
  // Fixed program and arguments (no shell): the repo's own TypeScript build.
  const r = spawnSync(process.execPath, [tsc, '-b', join(root, 'packages', 'core'), join(root, 'packages', 'cli')], { stdio: 'inherit', cwd: root });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// `start` serves the dashboard: build it once too (vite, the repo's own build script) unless it is disabled.
const ui = join(root, 'packages', 'ui', 'dist', 'index.html');
if (process.argv[2] === 'start' && !existsSync(ui) && !process.env.SUPROV_NO_UI && !process.env.SUPROV_UI_DIR) {
  process.stderr.write('suprov: building the dashboard once (about 15 s)…\n');
  // Under npm, its own CLI; otherwise `npm` from PATH. Fixed arguments, no shell.
  const npmCli = process.env.npm_execpath;
  const [cmd, pre] = npmCli && npmCli.endsWith('.js') ? [process.execPath, [npmCli]] : [process.platform === 'win32' ? 'npm.cmd' : 'npm', []];
  const r = spawnSync(cmd, [...pre, 'run', 'build', '-w', '@suprov/ui'], { stdio: 'inherit', cwd: root });
  if (r.status !== 0) process.stderr.write('suprov: the dashboard build failed; starting the API without it.\n');
}

await import(pathToFileURL(cli).href);
