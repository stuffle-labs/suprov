import { z } from 'zod';
import { Tag } from './schema.js';

/**
 * A virtual model is a declarative routing class: required tags, excluded tags, a privacy floor and score
 * adjustments. `auto:*` names resolve through this table; no code branches on a virtual model's name.
 */
export const VirtualModelDef = z.object({
  id: z.string().regex(/^auto(:[a-z0-9-]+)?$/),
  description: z.string(),
  /** Operation kinds this class serves (e.g. chat, embeddings, image-generation). */
  kinds: z.array(z.string()).min(1),
  require: z.array(Tag).default([]),
  /** Each inner list is an alternative: the model must carry all tags of at least one group. */
  requireAny: z.array(z.array(Tag)).optional(),
  exclude: z.array(Tag).default([]),
  /** Minimum privacy mode applied when this class is requested. */
  privacy: z.enum(['standard', 'no-train', 'local-only']).optional(),
  /** Only recurring free tiers, local runtimes and operator free-use models within budget (bypasses `allowPaid`). */
  freeOnly: z.boolean().default(false),
  /** Multipliers applied to scoring weights, e.g. `{ latency: 2 }`. */
  weights: z.record(z.string(), z.number()).prefault({}),
  /** Prefer low quality tiers (small, fast models) instead of high ones. */
  preferSmall: z.boolean().default(false),
});
export type VirtualModelDef = z.infer<typeof VirtualModelDef>;
export type VirtualModelDefInput = z.input<typeof VirtualModelDef>;

const TEXT = ['chat', 'chat-stream'];

/** Built-in virtual models. Override or extend with `virtualModels` in config (same shape). */
export const DEFAULT_VIRTUAL_MODELS: VirtualModelDefInput[] = [
  { id: 'auto', description: 'Best available model with predicted headroom', kinds: [...TEXT, 'embeddings', 'image-generation', 'image-edit', 'audio-transcription', 'speech', 'workflow', 'video-generation'] },
  { id: 'auto:fast', description: 'Lowest-latency small/mid model with headroom', kinds: TEXT, weights: { latency: 2 }, preferSmall: true },
  { id: 'auto:reasoning', description: 'Reasoning-capable models only', kinds: TEXT, require: ['reasoning'], weights: { quality: 1.5 } },
  { id: 'auto:private', description: 'Local runtimes and providers that do not train on your data', kinds: [...TEXT, 'embeddings', 'image-generation', 'image-edit', 'audio-transcription', 'speech', 'workflow'], privacy: 'no-train' },
  { id: 'auto:free', description: 'Recurring free tiers, local runtimes and operator free-use models within their daily budget', kinds: [...TEXT, 'embeddings', 'image-generation', 'image-edit', 'audio-transcription', 'speech', 'workflow'], freeOnly: true },
  { id: 'auto:free-fast', description: 'Fastest small free model (recurring free tiers, local runtimes, operator free-use models)', kinds: TEXT, freeOnly: true, weights: { latency: 2 }, preferSmall: true },
  { id: 'auto:embed', description: 'Best available embeddings model', kinds: ['embeddings'] },
  { id: 'auto:vision', description: 'Chat models that accept images', kinds: TEXT, require: ['vision'] },
  { id: 'auto:image', description: 'Best available image-generation model', kinds: ['image-generation', 'image-edit', 'workflow'], require: ['image-out'] },
  { id: 'auto:transcribe', description: 'Best available speech-to-text model', kinds: ['audio-transcription'], require: ['transcription'] },
  { id: 'auto:video', description: 'Best available video-generation model', kinds: ['video-generation'], require: ['video-out'] },
  { id: 'auto:tts', description: 'Best available text-to-speech model', kinds: ['speech'], require: ['tts'] },
];

export class VirtualModelTable {
  private readonly byId = new Map<string, VirtualModelDef>();

  constructor(defs: VirtualModelDefInput[] = DEFAULT_VIRTUAL_MODELS, overrides: VirtualModelDefInput[] = []) {
    for (const d of [...defs, ...overrides]) {
      const v = VirtualModelDef.parse(d);
      this.byId.set(v.id, v);
    }
  }

  get(id: string): VirtualModelDef | undefined {
    return this.byId.get(id);
  }

  list(): VirtualModelDef[] {
    return [...this.byId.values()];
  }
}
