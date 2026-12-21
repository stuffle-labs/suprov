import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { publicEdition } from './public.js';
import type { EditionPlugin } from './types.js';

/** Finds `internal/` next to `packages/` by walking up from this file. */
function findInternalEntry(): string | undefined {
  const explicit = process.env.SUPROV_EDITION_MODULE;
  if (explicit) return resolve(explicit);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    for (const rel of ['internal/dist/index.js', 'internal/index.js']) {
      const p = join(dir, rel);
      if (existsSync(p)) return p;
    }
    dir = dirname(dir);
  }
  return undefined;
}

/**
 * Selects the edition plugin from `EDITION` (default `public`). Any other edition is loaded by dynamic
 * import of its module, which must export `edition` (or a default) implementing EditionPlugin.
 * A missing module is an error only when that edition was explicitly requested.
 */
export async function loadEdition(name = process.env.EDITION ?? 'public'): Promise<EditionPlugin> {
  if (name === 'public') return publicEdition;
  const entry = findInternalEntry();
  if (!entry) throw new Error(`EDITION=${name} requested but no edition module was found (set SUPROV_EDITION_MODULE)`);
  const mod = (await import(pathToFileURL(entry).href)) as { edition?: EditionPlugin; default?: EditionPlugin };
  const plugin = mod.edition ?? mod.default;
  if (!plugin || typeof plugin.keySource !== 'function' || typeof plugin.auth !== 'function') {
    throw new Error(`edition module ${entry} does not export a valid EditionPlugin`);
  }
  return plugin;
}
