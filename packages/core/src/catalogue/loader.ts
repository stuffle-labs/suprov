import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ProviderSpec } from './schema.js';

export interface CatalogueIssue {
  file: string;
  message: string;
}

export interface Catalogue {
  providers: Map<string, ProviderSpec>;
  issues: CatalogueIssue[];
}

export interface LoadCatalogueOptions {
  /** Directories loaded in order; later entries override earlier ones by id. */
  dirs?: string[];
  includeRetired?: boolean;
  /** Throw instead of collecting issues. */
  strict?: boolean;
}

/** Finds the built-in providers/ directory shipped with the package or repo. */
export function builtinProvidersDir(): string {
  const env = process.env.SUPROV_PROVIDERS_DIR;
  if (env) return resolve(env);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'providers');
    if (existsSync(candidate) && readdirSync(candidate).some((f) => f.endsWith('.yaml'))) return candidate;
    dir = dirname(dir);
  }
  return join(process.cwd(), 'providers');
}

export function parseProviderYaml(text: string, file = '<inline>'): ProviderSpec {
  const raw = YAML.parse(text);
  const res = ProviderSpec.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`${file}: ${msg}`);
  }
  return res.data;
}

export function loadCatalogue(opts: LoadCatalogueOptions = {}): Catalogue {
  const dirs = opts.dirs ?? [builtinProvidersDir()];
  const providers = new Map<string, ProviderSpec>();
  const issues: CatalogueIssue[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      const file = join(dir, f);
      try {
        const spec = parseProviderYaml(readFileSync(file, 'utf8'), file);
        if (spec.status === 'retired' && !opts.includeRetired) {
          providers.delete(spec.id);
          continue;
        }
        providers.set(spec.id, spec);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (opts.strict) throw err;
        issues.push({ file, message });
      }
    }
  }
  return { providers, issues };
}
