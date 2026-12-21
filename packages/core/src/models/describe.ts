import type { ModelHint, ModelPricing, ModelSpec, ProviderSpec, Tag } from '../catalogue/schema.js';
import { inferModelSpec } from '../catalogue/infer.js';

/** What a model listing itself says about a model's kind. Reported by the provider, so it beats inference. */
export const MODEL_KINDS = ['chat', 'embeddings', 'rerank', 'image', 'transcription', 'tts', 'video'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** Facts a provider's model listing reported for one id (never guessed). */
export interface ModelFacts {
  kind?: ModelKind;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Price the listing itself reports (OpenRouter, Vercel AI Gateway, LLM7, …). */
  pricing?: ModelPricing;
}

const CHAT_FEATURES = ['tools', 'vision', 'reasoning'] as const;

/** Kind → spec with the capabilities the kind implies. Chat keeps inferred chat features (tools, vision, …). */
const KIND_LAYERS: Record<ModelKind, (b: ModelSpec) => ModelSpec> = {
  chat: (b) => ({ ...b, capabilities: { chat: true, ...Object.fromEntries(CHAT_FEATURES.filter((f) => b.capabilities[f]).map((f) => [f, true])) }, tags: undefined, tagsInferred: undefined }),
  embeddings: (b) => ({ ...b, capabilities: { embeddings: true }, tags: undefined, tagsInferred: undefined }),
  rerank: (b) => ({ ...b, capabilities: { rerank: true }, tags: undefined, tagsInferred: undefined }),
  image: (b) => ({ ...b, capabilities: {}, tags: b.tags?.includes('image-out') ? b.tags : ['text-in', 'image-out'], tagsInferred: true }),
  transcription: (b) => ({ ...b, capabilities: { audio: true }, tags: undefined, tagsInferred: undefined }),
  tts: (b) => ({ ...b, capabilities: {}, tags: ['text-in', 'audio-out', 'tts'], tagsInferred: true }),
  video: (b) => ({ ...b, capabilities: {}, tags: ['text-in', 'video-out'], tagsInferred: true }),
};

/** Compiled hint globs (catalogue data, so the set is small and stable). */
const GLOBS = new Map<string, RegExp>();
const glob = (match: string): RegExp => {
  let re = GLOBS.get(match);
  if (!re) GLOBS.set(match, (re = new RegExp(`^${match.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')));
  return re;
};

/** Case-insensitive glob (`*`, `?`) or exact id. */
export function hintMatches(match: string, id: string): boolean {
  if (!/[*?]/.test(match)) return match.toLowerCase() === id.toLowerCase();
  return glob(match).test(id);
}

/** Every hint of the provider that applies to `id`, in declaration order. */
export function hintsFor(p: ProviderSpec, id: string): ModelHint[] {
  return (p.modelHints ?? []).filter((h) => hintMatches(h.match, id));
}

function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function layer(base: ModelSpec, over: Partial<ModelSpec>): ModelSpec {
  return { ...base, ...defined(over), capabilities: over.capabilities ?? base.capabilities };
}

function hintLayer(base: ModelSpec, h: ModelHint): Partial<ModelSpec> {
  const { match: _m, source: _s, verifiedAt: _v, capabilities, tags, limits, ...scalars } = h;
  return {
    ...scalars,
    ...(capabilities ? { capabilities: { ...base.capabilities, ...capabilities } } : {}),
    ...(tags ? { tags: tags as Tag[], tagsInferred: false } : {}),
    ...(limits ? { limits: { ...(base.limits ?? {}), ...limits } } : {}),
  };
}

/**
 * The effective spec of a model id a provider offers: defaults → inferred from the id → facts the provider's
 * listing reported → the catalogue's `modelHints` (curated, highest precedence). Pure; describes, never invents.
 */
export function describeModel(p: ProviderSpec, id: string, facts: ModelFacts = {}): ModelSpec {
  let spec = inferModelSpec(id);
  if (facts.kind) spec = KIND_LAYERS[facts.kind](spec);
  spec = layer(spec, { displayName: facts.displayName, contextWindow: facts.contextWindow, maxOutputTokens: facts.maxOutputTokens, pricing: facts.pricing });
  for (const h of hintsFor(p, id)) spec = layer(spec, hintLayer(spec, h));
  return spec;
}
