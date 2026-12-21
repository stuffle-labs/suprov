import type { ModelPricing } from '../../../catalogue/schema.js';
import type { ModelFacts, ModelKind } from '../../../models/describe.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { UpstreamError, type ProtocolContext } from '../types.js';

type Entry = Record<string, any>;

/**
 * How one provider API lists its models: where the entries are, which field is the id, and what facts
 * (kind, context window, display name) the entry reports. A shape is data; ListingCodec does the I/O.
 */
export interface ListingShape {
  /** Codec id, selectable from YAML `discovery:` or `protocol.operations.models`. */
  id: string;
  entries(body: any): Entry[];
  modelId(e: Entry): string | undefined;
  facts?(e: Entry): ModelFacts;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? Math.floor(v) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Provider-reported type strings → model kind (OpenAI-compatible `type`, Cohere `endpoints`, watsonx `functions`, …). */
const KIND_BY_LABEL: Record<string, ModelKind> = {
  chat: 'chat',
  language: 'chat',
  code: 'chat',
  text: 'chat',
  'text-generation': 'chat',
  text_chat: 'chat',
  text_generation: 'chat',
  generate: 'chat',
  embedding: 'embeddings',
  embeddings: 'embeddings',
  embed: 'embeddings',
  'text embeddings': 'embeddings',
  rerank: 'rerank',
  'text classification': 'rerank',
  image: 'image',
  'text-to-image': 'image',
  'text-to-speech': 'tts',
  tts: 'tts',
  'automatic speech recognition': 'transcription',
  transcription: 'transcription',
  audio: 'transcription',
  video: 'video',
  'text-to-video': 'video',
  'image-to-video': 'video',
};

/** First label (in the provider's order) that maps to a known kind. */
function kindOf(labels: unknown): ModelKind | undefined {
  const list = (Array.isArray(labels) ? labels : [labels]).map((l) => String((l as Entry)?.id ?? (l as Entry)?.name ?? l ?? '').toLowerCase());
  return list.map((l) => KIND_BY_LABEL[l]).find(Boolean);
}

/** Bedrock modalities → kind. Ordered: first matching output modality wins. */
const KIND_BY_OUTPUT: Array<[string, ModelKind]> = [
  ['EMBEDDING', 'embeddings'],
  ['IMAGE', 'image'],
  ['SPEECH', 'tts'],
  ['TEXT', 'chat'],
];

const arr = (v: unknown): Entry[] => (Array.isArray(v) ? v : []);

/** A non-negative finite price from a number or numeric string; negatives mean "variable" and are dropped. */
const price = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/**
 * Token prices a listing entry reports, normalised to USD per 1M tokens. Shapes are keyed by the fields
 * present: `{prompt, completion}` per token (OpenRouter, Kilo), `{input, output}` per token (Vercel), or
 * `{input, output, unit: '1M tokens'}` (LLM7).
 */
function listedPricing(p: Entry | undefined): ModelPricing | undefined {
  if (!p || typeof p !== 'object') return undefined;
  // Prices in another currency (e.g. INR) cannot be compared with USD figures; they are left to cited hints.
  if (p.currency !== undefined && String(p.currency).toUpperCase() !== 'USD') return undefined;
  const perM = /1M/i.test(String(p.unit ?? '')) ? 1 : 1_000_000;
  const input = price(p.prompt ?? p.input);
  const output = price(p.completion ?? p.output);
  if (input === undefined || (output === undefined && (p.completion ?? p.output) !== undefined)) return undefined;
  return { unit: 'token', inputPerM: input * perM, outputPerM: (output ?? 0) * perM };
}

export const LISTING_SHAPES: ListingShape[] = [
  /** OpenAI-compatible `GET /models` (also Anthropic, Gemini-compat, Groq, OpenRouter, Together, Ollama, vLLM, …). */
  {
    id: 'openai-models',
    entries: (b) => (Array.isArray(b) ? b : arr(b?.data ?? b?.models ?? b?.result)),
    modelId: (e) => str(e.id) ?? str(e.model_id) ?? str(e.name),
    // `type` (Together, Groq, …) or a capability list (`capabilities: ["text-to-video"]`) names the kind.
    facts: (e) => ({ kind: kindOf(e.type ?? (Array.isArray(e.capabilities) ? e.capabilities : undefined)), displayName: str(e.display_name), contextWindow: num(e.context_window ?? e.context_length ?? e.max_context_length), pricing: listedPricing(e.pricing) }),
  },
  /** Cloudflare Workers AI `GET /ai/models/search`: `{ result: [{ name, task: { name } }] }`. */
  {
    id: 'cloudflare-models',
    entries: (b) => arr(b?.result),
    modelId: (e) => str(e.name),
    facts: (e) => ({ kind: kindOf(e.task?.name), contextWindow: num(arr(e.properties).find((p) => p.property_id === 'context_window')?.value) }),
  },
  /** Cohere `GET /v1/models`: `{ models: [{ name, endpoints: [chat|embed|rerank], context_length }] }`. */
  {
    id: 'cohere-models',
    entries: (b) => arr(b?.models),
    modelId: (e) => str(e.name),
    facts: (e) => ({ kind: kindOf(e.endpoints), contextWindow: num(e.context_length) }),
  },
  /** Bedrock `GET /foundation-models`: `{ modelSummaries: [{ modelId, outputModalities }] }`. */
  {
    id: 'bedrock-models',
    entries: (b) => arr(b?.modelSummaries),
    modelId: (e) => str(e.modelId),
    facts: (e) => ({ kind: KIND_BY_OUTPUT.find(([m]) => arr(e.outputModalities).includes(m as never))?.[1], displayName: str(e.modelName) }),
  },
  /** watsonx `GET /foundation_model_specs`: `{ resources: [{ model_id, functions: [{ id }], model_limits }] }`. */
  {
    id: 'watsonx-models',
    entries: (b) => arr(b?.resources),
    modelId: (e) => str(e.model_id),
    facts: (e) => ({ kind: kindOf(e.functions), displayName: str(e.label), contextWindow: num(e.model_limits?.max_sequence_length) }),
  },
  /** Deepgram `GET /v1/models`: `{ stt: [{ canonical_name }], tts: [{ canonical_name }] }`. */
  {
    id: 'deepgram-models',
    entries: (b) => [...arr(b?.stt).map((e) => ({ ...e, kind: 'transcription' })), ...arr(b?.tts).map((e) => ({ ...e, kind: 'tts' }))],
    modelId: (e) => str(e.canonical_name) ?? str(e.name),
    facts: (e) => ({ kind: e.kind as ModelKind }),
  },
  /**
   * Azure AI Foundry project `GET /api/projects/{project}/deployments`: `{ value: [{ name, capabilities: { chat_completion | embeddings } }] }`.
   * Chat and embeddings deployments only (realtime, transcription and TTS deployments report neither as true).
   */
  {
    id: 'foundry-project-deployments',
    entries: (b) => arr(b?.value).filter((e) => String(e.capabilities?.chat_completion) === 'true' || String(e.capabilities?.embeddings) === 'true'),
    modelId: (e) => str(e.name),
    facts: (e) => ({ kind: String(e.capabilities?.chat_completion) === 'true' ? 'chat' : 'embeddings', displayName: str(e.modelName) }),
  },
  /** Azure OpenAI data plane `GET /openai/deployments`: `{ data: [{ id, model }] }` (older versions: `value`). */
  {
    id: 'azure-data-plane-deployments',
    entries: (b) => arr(b?.data ?? b?.value),
    modelId: (e) => str(e.id) ?? str(e.name),
  },
  /** Vertex AI `GET publishers/google/models`: `{ publisherModels: [{ name: "publishers/google/models/<id>" }] }`. */
  {
    id: 'vertex-publisher-models',
    entries: (b) => arr(b?.publisherModels),
    modelId: (e) => str(e.name)?.replace(/^publishers\/[^/]+\/models\//, ''),
  },
];

/** Reads one listing endpoint with one shape. */
async function readListing(endpoint: string, shape: ListingShape, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'models'>> {
  const { res, latencyMs, body } = await parts.transport.json(endpoint, ctx, { timeoutMs: ctx.timeoutMs ?? 10_000 });
  const facts: Record<string, ModelFacts> = {};
  const ids: string[] = [];
  for (const e of shape.entries(body)) {
    const raw = shape.modelId(e);
    if (!raw) continue;
    const [id] = parts.mapModelIds([raw]);
    if (facts[id]) continue;
    ids.push(id);
    facts[id] = shape.facts?.(e) ?? {};
  }
  return { status: res.status, headers: res.headers, latencyMs, listed: true, models: ids, facts };
}

/** Lists a provider's models through its `models` endpoint; the listing is the provider's model universe. */
export class ListingCodec implements OperationCodec<'models'> {
  readonly op = 'models' as const;
  constructor(private readonly shape: ListingShape) {}
  get id(): string {
    return this.shape.id;
  }
  run(_req: undefined, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'models'>> {
    return readListing('models', this.shape, ctx, parts);
  }
}

/** One step of a tiered discovery: an endpoint, how to read it, and what its listing means. */
export interface ListingTier {
  endpoint: string;
  shape: ListingShape;
  scope: 'callable' | 'catalogue';
  /** Key fields the endpoint needs; the tier is skipped when the key lacks one. */
  requires?: string[];
}

/** Failure kinds after which the next tier is tried (the endpoint does not exist here); anything else is conclusive. */
const NEXT_TIER: ReadonlySet<string> = new Set(['not_supported', 'client']);

/**
 * Tries listing endpoints in order and returns the first that answers, tagged with what that listing means
 * (e.g. Azure AI Foundry: project deployments → data-plane deployments → the platform catalogue).
 */
export class TieredListingCodec implements OperationCodec<'models'> {
  readonly op = 'models' as const;
  constructor(
    readonly id: string,
    private readonly tiers: ListingTier[],
  ) {}
  async run(_req: undefined, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'models'>> {
    const usable = this.tiers.filter((t) => (t.requires ?? []).every((f) => ctx.key.fields?.[f]));
    let last: UpstreamError | undefined;
    for (const t of usable) {
      try {
        return { ...(await readListing(t.endpoint, t.shape, ctx, parts)), scope: t.scope };
      } catch (err) {
        if (!(err instanceof UpstreamError) || !NEXT_TIER.has(err.kind)) throw err;
        last = err;
      }
    }
    throw last ?? new UpstreamError(`${ctx.provider.id}: no listing endpoint applies to this key`, 'not_supported', 501);
  }
}

/**
 * For APIs whose listing refuses the key's credential type (Vertex AI API-key mode): the provider's curated
 * exact-id `modelHints` are the listing, and the credential is validated with a free call against the first one
 * (e.g. `countTokens`). The key's `models` field still overrides, as for every provider.
 */
export class CuratedListingCodec implements OperationCodec<'models'> {
  readonly op = 'models' as const;
  constructor(
    readonly id: string,
    private readonly probe: { endpoint: string; body: unknown },
  ) {}
  async run(_req: undefined, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'models'>> {
    const ids = (ctx.provider.modelHints ?? []).map((h) => h.match).filter((m) => !/[*?]/.test(m));
    // Validate against a model the key will actually call: its first configured id, else the first curated one.
    const target = (ctx.key.fields?.models ?? '').split(',').map((m) => m.trim()).find(Boolean) ?? ids[0];
    if (!target) throw new UpstreamError(`${ctx.provider.id}: no curated models to validate against`, 'not_supported', 501);
    const { res, latencyMs } = await parts.transport.send(this.probe.endpoint, { ...ctx, model: target }, { body: this.probe.body, timeoutMs: ctx.timeoutMs ?? 10_000 });
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers, latencyMs, listed: true, models: ids, facts: {}, scope: 'callable' };
  }
}

/** Curated listings by codec id: the probe each one validates the credential with. */
export const CURATED_LISTINGS: Array<{ id: string; probe: { endpoint: string; body: unknown } }> = [
  { id: 'vertex-curated', probe: { endpoint: 'count-tokens', body: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] } } },
];

const shape = (id: string): ListingShape => LISTING_SHAPES.find((s) => s.id === id)!;

/** Tiered discovery strategies by codec id (selectable from YAML `discovery:`). */
export const TIERED_LISTINGS: Array<{ id: string; tiers: ListingTier[] }> = [
  {
    id: 'foundry-deployments',
    tiers: [
      { endpoint: 'project-deployments', shape: shape('foundry-project-deployments'), scope: 'callable', requires: ['project'] },
      { endpoint: 'deployments', shape: shape('azure-data-plane-deployments'), scope: 'callable' },
      { endpoint: 'models', shape: shape('openai-models'), scope: 'catalogue' },
    ],
  },
];

/**
 * The provider API has no model listing (`discovery: none`): validates the credential with an authenticated
 * GET of the protocol's `models` endpoint when it has one; the model ids come from operator configuration.
 */
export class NoListingCodec implements OperationCodec<'models'> {
  readonly id = 'none';
  readonly op = 'models' as const;
  async run(_req: undefined, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'models'>> {
    const { res, latencyMs } = await parts.transport.send('models', ctx, { timeoutMs: ctx.timeoutMs ?? 10_000 });
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers, latencyMs, listed: false, models: [] };
  }
}
