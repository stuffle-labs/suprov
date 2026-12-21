import type { ModelRoute, ProviderSpec, Quirks } from '../../catalogue/schema.js';
import { hintMatches } from '../../models/describe.js';
import { AuthRegistry } from './auth.js';
import { composeDecorators, MODEL_ID_TRANSFORMS } from './decorators.js';
import { TemplateEndpointResolver } from './endpoints.js';
import { ErrorClassifierRegistry } from './errors.js';
import { PROTOCOL_PRESETS, type ProtocolPreset } from './presets.js';
import { Protocol, type AnyCodec, type ProtocolOp, type ProtocolParts } from './protocol.js';
import { ModelGates } from './model-gate.js';
import { QuotaReaderRegistry } from './quota.js';
import { CodecRegistry } from './registry.js';
import { StreamDecoderRegistry } from './stream.js';
import { ToolCodecRegistry } from './tools.js';
import { Transport } from './transport.js';
import type { QuotaSignalReader } from './types.js';

function mergeQuirks(a: Quirks = {}, b: Quirks = {}): Quirks {
  return {
    ...a,
    ...b,
    dropFields: [...new Set([...(a.dropFields ?? []), ...(b.dropFields ?? [])])],
    renameFields: { ...(a.renameFields ?? {}), ...(b.renameFields ?? {}) },
    injectFields: { ...(a.injectFields ?? {}), ...(b.injectFields ?? {}) },
    urls: { ...(a.urls ?? {}), ...(b.urls ?? {}) },
    query: { ...(a.query ?? {}), ...(b.query ?? {}) },
    extraHeaders: { ...(a.extraHeaders ?? {}), ...(b.extraHeaders ?? {}) },
  };
}

/** The provider as seen through a model route: same credential and base URL, another wire format. */
function routeSpec(provider: ProviderSpec, r: ModelRoute): ProviderSpec {
  return { ...provider, apiStyle: r.apiStyle, quirks: r.quirks, protocol: r.protocol, discovery: undefined, modelRoutes: undefined };
}

function pick<T>(registry: { get(id: string): T | undefined }, id: string, what: string, provider: string): T {
  const v = registry.get(id);
  if (!v) throw new Error(`${provider}: unknown ${what} "${id}"`);
  return v;
}

/**
 * Builds a Protocol for a provider from registries: preset (by `apiStyle`) ⊕ `protocol:` overrides ⊕
 * `quirks:`. All selection is map lookup; nothing here knows any provider by id.
 */
export class ProtocolFactory {
  readonly auth = new AuthRegistry();
  readonly streams = new StreamDecoderRegistry();
  readonly tools = new ToolCodecRegistry();
  readonly quota = new QuotaReaderRegistry();
  readonly errors = new ErrorClassifierRegistry();
  readonly codecs = new CodecRegistry();
  readonly presets = new Map<string, ProtocolPreset>(Object.entries(PROTOCOL_PRESETS));
  /** Per-provider model gates, shared by every transport this factory builds. */
  readonly gates = new ModelGates();
  private readonly cache = new WeakMap<ProviderSpec, Protocol>();

  /** Register or override a preset for an API style. */
  registerPreset(style: string, preset: ProtocolPreset): void {
    this.presets.set(style, preset);
  }

  /** The protocol for a provider (cached per spec object). Invalid compositions yield an unsupported protocol. */
  for(provider: ProviderSpec): Protocol {
    let p = this.cache.get(provider);
    if (!p) {
      p = this.build(provider);
      this.cache.set(provider, p);
    }
    return p;
  }

  build(provider: ProviderSpec): Protocol {
    try {
      return this.compose(provider);
    } catch (err) {
      return new Protocol(provider.apiStyle, this.emptyParts(provider), new Map(), (err as Error).message);
    }
  }

  private compose(provider: ProviderSpec): Protocol {
    const preset = this.presets.get(provider.apiStyle) ?? this.presets.get('native')!;
    const o = provider.protocol ?? {};
    const quirks = mergeQuirks(preset.quirks, provider.quirks);
    const auth = pick(this.auth, o.auth ?? preset.auth ?? provider.auth.type, 'auth strategy', provider.id);
    const quota = (o.quota ?? preset.quota).map((id) => pick<QuotaSignalReader>(this.quota, id, 'quota reader', provider.id));
    const transport = new Transport(
      new TemplateEndpointResolver(preset.endpoints, quirks.urls ?? {}, { ...(preset.query ?? {}), ...(quirks.query ?? {}) }),
      auth,
      { ...(preset.authOptions ?? {}), ...(o.authOptions ?? {}) },
      pick(this.errors, o.errors ?? preset.errors, 'error classifier', provider.id),
      quota,
      { ...(preset.headers ?? {}), ...(quirks.extraHeaders ?? {}) },
      this.gates,
      quirks.modelTemplate,
    );
    const transform = MODEL_ID_TRANSFORMS[quirks.modelIdTransform ?? 'identity'] ?? MODEL_ID_TRANSFORMS.identity;
    const template = quirks.modelTemplate;
    const parts: ProtocolParts = {
      provider,
      transport,
      stream: pick(this.streams, o.stream ?? preset.stream, 'stream decoder', provider.id),
      tools: pick(this.tools, preset.tools, 'tool codec', provider.id),
      quota,
      quirks,
      decorate: composeDecorators(quirks),
      mapModelIds: transform,
      upstreamModel: (id) => (template ? template.replace('{model}', id) : id),
    };
    const codecs = new Map<ProtocolOp, AnyCodec>();
    // `discovery:` names the model-listing codec (the provider's ModelDiscovery strategy).
    const ops = { ...preset.operations, ...((o.operations ?? {}) as Partial<Record<ProtocolOp, string>>), ...(provider.discovery ? { models: provider.discovery } : {}) };
    for (const [op, id] of Object.entries(ops) as Array<[ProtocolOp, string | undefined]>) {
      if (!id) continue;
      const codec = pick(this.codecs, id, 'operation codec', provider.id);
      if (codec.op !== op) throw new Error(`${provider.id}: codec ${id} implements ${codec.op}, not ${op}`);
      codecs.set(op, codec);
    }
    const routes = (provider.modelRoutes ?? []).map((r) => ({ matches: (m: string) => hintMatches(r.match, m), protocol: this.compose(routeSpec(provider, r)) }));
    return new Protocol(provider.apiStyle, parts, codecs, preset.unsupportedReason, routes);
  }

  private emptyParts(provider: ProviderSpec): ProtocolParts {
    const preset = this.presets.get('native')!;
    return {
      provider,
      transport: new Transport(new TemplateEndpointResolver(preset.endpoints), this.auth.get('none')!, {}, this.errors.get('http-status')!, [], {}, this.gates),
      stream: this.streams.get('sse')!,
      tools: this.tools.get('openai')!,
      quota: [],
      quirks: {},
      decorate: composeDecorators({}),
      mapModelIds: (ids) => ids,
      upstreamModel: (id) => id,
    };
  }
}
