import type { ModelSpec, ProviderSpec, Tag } from '../catalogue/schema.js';
import { isFreeModel } from '../catalogue/free.js';
import { modelTags } from '../catalogue/tags.js';
import type { ProviderKey } from '../types.js';

/** What a key offers, one row per model: the shape both dashboards' provider-card model lists read. */
export interface OfferedModel {
  id: string;
  displayName?: string;
  capabilities: OfferedCapability[];
  contextWindow: number | null;
  free: boolean;
  /** USD per 1M tokens (or per unit), when the catalogue or listing knows it. */
  price: { unit: string; inputPerM?: number; outputPerM?: number; perImage?: number; perSecond?: number; perMChars?: number; perRequest?: number } | null;
  /** `available`, or `cooling-down` (with until and reason) after a failure that would repeat. */
  status: 'available' | 'cooling-down';
  until: string | null;
  reason: string | null;
  /** Keys (ids) that offer it. */
  keys: string[];
  /** False when the provider's model gate refuses it (never called, never routed). */
  enabled: boolean;
}

export type OfferedCapability = 'chat' | 'embeddings' | 'image' | 'video' | 'speech';

/** Capability chip → tags that count as it (data, not branches). Order is the display order. */
const CAPABILITY_TAGS: ReadonlyArray<{ cap: OfferedCapability; tags: readonly Tag[] }> = [
  { cap: 'chat', tags: ['text-out'] },
  { cap: 'embeddings', tags: ['embedding-out'] },
  { cap: 'image', tags: ['image-out', 'image-edit', 'inpainting', 'img2img', 'upscale'] },
  { cap: 'video', tags: ['video-out'] },
  { cap: 'speech', tags: ['audio-out', 'audio-in', 'transcription', 'tts'] },
];

/**
 * The model's capability chips. Model specs default to `chat: true`, so a model that declares another primary output
 * (embeddings, images, video, speech) shows chat only when chat is declared explicitly in its tags.
 */
export function capabilitiesOf(m: ModelSpec, p: ProviderSpec): OfferedCapability[] {
  const tags = new Set(modelTags(m, p));
  const caps = CAPABILITY_TAGS.filter((c) => c.tags.some((t) => tags.has(t))).map((c) => c.cap);
  const other = caps.some((c) => c !== 'chat');
  return other && !m.tags?.includes('text-out') ? caps.filter((c) => c !== 'chat') : caps;
}

function priceOf(m: ModelSpec): OfferedModel['price'] {
  const pr = m.pricing;
  if (!pr) return null;
  const { unit = 'token', inputPerM, outputPerM, perImage, perSecond, perMChars, perRequest } = pr;
  const known = { inputPerM, outputPerM, perImage, perSecond, perMChars, perRequest };
  const set = Object.fromEntries(Object.entries(known).filter(([, v]) => v !== undefined));
  return Object.keys(set).length ? { unit, ...set } : null;
}

export interface OfferedDeps {
  provider: ProviderSpec;
  keys: ProviderKey[];
  modelsFor: (p: ProviderSpec, k: ProviderKey) => ModelSpec[];
  /** Active cooldown of (provider, key, model), if any. */
  cooldown: (providerId: string, keyId: string, model: string) => { until: number; reason: string } | undefined;
  /** Whether the provider's model gate allows the model (default: allowed). */
  gated?: (model: string) => boolean;
}

/**
 * Every model a provider's keys offer, merged across keys. A model is cooling down only when every key that offers
 * it is cooling down (any key with room makes it usable); the earliest end wins. Sorted by id.
 */
export function offeredModels({ provider: p, keys, modelsFor, cooldown, gated = () => true }: OfferedDeps): OfferedModel[] {
  const out = new Map<string, { spec: ModelSpec; keys: string[]; cooling: Array<{ until: number; reason: string }> }>();
  for (const k of keys) {
    for (const m of modelsFor(p, k)) {
      const row = out.get(m.id) ?? { spec: m, keys: [], cooling: [] };
      row.keys.push(k.id);
      const c = cooldown(p.id, k.id, m.id);
      if (c) row.cooling.push(c);
      out.set(m.id, row);
    }
  }
  return [...out.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, r]) => {
      const cooling = r.cooling.length === r.keys.length ? r.cooling.sort((a, b) => a.until - b.until)[0] : undefined;
      return {
        id,
        displayName: r.spec.displayName,
        capabilities: capabilitiesOf(r.spec, p),
        contextWindow: r.spec.contextWindow ?? r.spec.limits?.contextWindow ?? null,
        free: isFreeModel(p, r.spec),
        price: priceOf(r.spec),
        status: cooling ? 'cooling-down' : 'available',
        until: cooling ? new Date(cooling.until).toISOString() : null,
        reason: cooling ? cooling.reason.slice(0, 200) : null,
        keys: r.keys,
        enabled: gated(id),
      };
    });
}
