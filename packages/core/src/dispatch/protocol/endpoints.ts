import type { ProviderSpec } from '../../catalogue/schema.js';
import type { ProviderKey } from '../../types.js';
import { UpstreamError, type EndpointResolver, type ProtocolContext } from './types.js';

/** A key field's value, falling back to the catalogue field's `default`. */
export function fieldValue(provider: ProviderSpec, key: ProviderKey, name: string): string | undefined {
  return key.fields?.[name] || provider.auth.extraFields?.find((f) => f.name === name)?.default;
}

/** Resolves `{placeholder}` segments in the provider base URL from the key's extra fields. */
export function resolveBaseUrl(provider: ProviderSpec, key: ProviderKey): string {
  const raw = key.baseUrl || provider.baseUrl;
  const url = raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name: string) => {
    const v = fieldValue(provider, key, name);
    if (!v) throw new UpstreamError(`provider ${provider.id} requires field "${name}"`, 'auth');
    return encodeURIComponent(v);
  });
  return url.replace(/\/+$/, '');
}

function stripSegments(base: string, n: number): string {
  const u = new URL(base);
  const parts = u.pathname.replace(/\/+$/, '').split('/');
  u.pathname = parts.slice(0, Math.max(1, parts.length - n)).join('/') || '/';
  return u.toString().replace(/\/+$/, '');
}

/** Expands `{base}`, `{base-N}`, `{model}`, `{<keyField>}` and caller vars in a URL template. */
export function expandTemplate(tpl: string, ctx: ProtocolContext, vars: Record<string, string> = {}): string {
  const base = resolveBaseUrl(ctx.provider, ctx.key);
  return tpl.replace(/\{([a-zA-Z0-9_-]+)\}/g, (whole, name: string) => {
    if (name === 'base') return base;
    const strip = /^base-(\d)$/.exec(name);
    if (strip) return stripSegments(base, Number(strip[1]));
    if (name === 'model') return encodeURIComponent(ctx.model);
    if (name === 'model-raw') return ctx.model;
    if (name in vars) return encodeURIComponent(vars[name]);
    const field = fieldValue(ctx.provider, ctx.key, name);
    if (field !== undefined) return encodeURIComponent(field);
    throw new UpstreamError(`url template ${tpl} needs "${whole}"`, 'auth');
  });
}

export interface EndpointTable {
  /** Endpoint name → URL template. */
  paths: Record<string, string>;
  /** When the key carries the named field, these templates replace the defaults (e.g. Azure apiVersion). */
  fieldVariants?: Record<string, Record<string, string>>;
}

/** Template-driven resolver: preset defaults, key-field variants, then YAML `quirks.urls`, then static query. */
export class TemplateEndpointResolver implements EndpointResolver {
  constructor(
    private readonly table: EndpointTable,
    private readonly overrides: Record<string, string> = {},
    private readonly query: Record<string, string> = {},
  ) {}

  template(endpoint: string, ctx: ProtocolContext): string | undefined {
    let tpl = this.overrides[endpoint];
    if (!tpl) {
      for (const [field, paths] of Object.entries(this.table.fieldVariants ?? {})) {
        if (ctx.key.fields?.[field] && paths[endpoint]) tpl = paths[endpoint];
      }
    }
    return tpl ?? this.table.paths[endpoint];
  }

  url(endpoint: string, ctx: ProtocolContext, vars?: Record<string, string>): string {
    const tpl = this.template(endpoint, ctx);
    if (!tpl) throw new UpstreamError(`${ctx.provider.id}: no ${endpoint} endpoint`, 'not_supported', 501);
    const u = new URL(expandTemplate(tpl, ctx, vars));
    for (const [k, v] of Object.entries(this.query)) u.searchParams.set(k, expandTemplate(v, ctx, vars));
    return u.toString();
  }
}
