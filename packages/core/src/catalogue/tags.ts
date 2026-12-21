import type { Capabilities, ModelSpec, ProviderSpec, Tag } from './schema.js';
import { isLocalProvider } from './schema.js';
import { isFreeModel } from './free.js';

/** Capability flag → tags it implies. Data, not branches: add a row to extend. */
const CAPABILITY_TAGS: Record<keyof Capabilities, readonly Tag[]> = {
  chat: ['text-in', 'text-out', 'streaming', 'system-prompt'],
  tools: ['tools'],
  vision: ['vision', 'image-in'],
  embeddings: ['text-in', 'embedding-out'],
  reasoning: ['reasoning'],
  rerank: ['text-in', 'rerank'],
  audio: ['audio-in', 'transcription'],
};

const LONG_CONTEXT = 128_000;

/** Provider-level traits that apply to every model it serves. */
const PROVIDER_TRAITS: Array<{ tag: Tag; when: (p: ProviderSpec) => boolean }> = [
  { tag: 'local', when: (p) => isLocalProvider(p) },
  { tag: 'private', when: (p) => isLocalProvider(p) || p.policy.trainsOnFreeData === false },
];

/** Model-level traits derived from catalogue facts. */
const MODEL_TRAITS: Array<{ tag: Tag; when: (m: ModelSpec, p?: ProviderSpec) => boolean }> = [
  { tag: 'free', when: (m, p) => (p ? isFreeModel(p, m) : !!m.free) },
  { tag: 'fast', when: (m) => m.qualityTier === 1 },
  { tag: 'long-context', when: (m, p) => (m.contextWindow ?? m.limits?.contextWindow ?? p?.limits.contextWindow ?? 0) >= LONG_CONTEXT },
];

/** Tags implied by the model's own `capabilities` flags (the legacy catalogue field). */
export function tagsFromCapabilities(caps: Capabilities | undefined): Tag[] {
  const out = new Set<Tag>();
  for (const [k, on] of Object.entries(caps ?? {}) as Array<[keyof Capabilities, boolean | undefined]>) {
    if (on) for (const t of CAPABILITY_TAGS[k] ?? []) out.add(t);
  }
  return [...out];
}

/**
 * The single source of a model's effective tags: declared `tags` (or ones derived from `capabilities` when
 * absent) plus traits from catalogue facts and the serving provider. Pure; no identity checks.
 */
export function modelTags(m: ModelSpec, p?: ProviderSpec): Tag[] {
  const hit = TAG_CACHE.get(m);
  if (hit && hit.p === p) return hit.tags;
  const tags = computeTags(m, p);
  TAG_CACHE.set(m, { p, tags });
  return tags;
}

/** Specs are immutable once described, so tags are cached per spec object (collected with it). */
const TAG_CACHE = new WeakMap<ModelSpec, { p?: ProviderSpec; tags: Tag[] }>();

function computeTags(m: ModelSpec, p?: ProviderSpec): Tag[] {
  const out = new Set<Tag>(m.tags?.length ? m.tags : tagsFromCapabilities(m.capabilities));
  for (const t of MODEL_TRAITS) if (t.when(m, p)) out.add(t.tag);
  if (p) for (const t of PROVIDER_TRAITS) if (t.when(p)) out.add(t.tag);
  return [...out].sort();
}

export function hasAllTags(have: readonly Tag[], need: readonly Tag[]): boolean {
  const s = new Set(have);
  return need.every((t) => s.has(t));
}
