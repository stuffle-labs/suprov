import type { Tag } from '../../catalogue/schema.js';
import { modelTags } from '../../catalogue/tags.js';
import type { VirtualModelTable } from '../../catalogue/virtual-models.js';
import type { DispatchResult, GateContext } from '../../gate/context.js';
import { GateError } from '../../gate/errors.js';
import type { Operation, OperationKind } from '../../gate/operation.js';
import type { Measure } from '../../gate/tokens/counters.js';
import type { ArtifactStore } from '../../gate/security/artifacts.js';
import type { ChatChunk, ChatRequest, EmbeddingsRequest } from '../../types.js';
import type { OpRequest, OpResult, ProtocolOp } from '../protocol/protocol.js';
import type { Artifact, ImageData, ProtocolContext } from '../protocol/types.js';
import type { Router } from '../routing/router.js';
import type { ScoredCandidate } from '../routing/types.js';
import type { ModalityHandler } from './types.js';

export interface HandlerDeps {
  router: Router;
  virtualModels: () => VirtualModelTable;
  artifacts: ArtifactStore;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Longest silence between stream chunks before a stream fails (default 60 s). */
  streamIdleTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  bufferedFirstByte?: boolean;
  clock?: () => number;
  /** Edition narrowing of the model list for a caller. */
  filterModels?: (claims: Record<string, unknown>, ids: string[]) => string[];
}

/** What each protocol operation demands of a model, as tags. Data drives routing; no per-kind branches. */
export const OPERATION_TAGS: Record<ProtocolOp, Tag[]> = {
  chat: ['text-out'],
  'chat-stream': ['text-out'],
  embeddings: ['embedding-out'],
  'image-generation': ['image-out'],
  'image-edit': ['image-out', 'image-edit'],
  'audio-transcription': ['transcription'],
  speech: ['tts'],
  workflow: [],
  'video-generation': ['video-out'],
  'video-status': [],
  'video-cancel': [],
  models: [],
};

/** Chat-request properties that imply required tags. */
const CHAT_REQUIREMENTS: Array<{ tag: Tag; when: (r: ChatRequest) => boolean }> = [
  { tag: 'tools', when: (r) => !!r.tools?.length && r.tool_choice !== 'none' },
  { tag: 'vision', when: (r) => (r.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url' || p.type === 'image')) },
];

/**
 * Shared routing + protocol call for every modality: plan with tag requirements, run through the router's
 * fallback loop with the gate's reservation, and call the selected protocol operation.
 */
export abstract class RoutedHandler<K extends OperationKind, P extends ProtocolOp> implements ModalityHandler {
  protected abstract readonly protocolOp: P;
  constructor(protected readonly deps: HandlerDeps) {}

  protected extraTags(_op: Operation<K>): Tag[] {
    return [];
  }

  protected protocolRequest(op: Operation<K>): OpRequest<P> {
    return op.payload as unknown as OpRequest<P>;
  }

  protected abstract toResult(value: OpResult<P>, ctx: GateContext, c: ScoredCandidate): DispatchResult | Promise<DispatchResult>;

  protected async route(ctx: GateContext) {
    const op = ctx.op as unknown as Operation<K>;
    const pctx = (c: ScoredCandidate): ProtocolContext => ({ provider: c.provider, key: c.key, model: c.model.id, signal: op.context.signal, fetch: this.deps.fetch, timeoutMs: this.deps.timeoutMs, firstByteTimeoutMs: this.deps.firstByteTimeoutMs, bufferedFirstByte: this.deps.bufferedFirstByte, clock: this.deps.clock });
    const { value, outcome } = await this.deps.router.execute<OpResult<P>>(
      op.requestedModel,
      { op: this.protocolOp, tags: [...OPERATION_TAGS[this.protocolOp], ...this.extraTags(op)], estTokens: ctx.capacityTokens, promptTokens: ctx.predicted?.inputTokens ?? 0 },
      (c) => c.protocol.run(this.protocolOp, this.protocolRequest(op), pctx(c)),
      { sessionId: op.requirements.sessionId, privacy: ctx.privacy, tier: ctx.tier, freeFallback: ctx.freeFallback, signal: op.context.signal, requireTags: ctx.requireTags, reservation: ctx.reservation, latencyOf: (v) => (v as { latencyMs?: number }).latencyMs },
    );
    return { value, outcome };
  }

  async handle(ctx: GateContext): Promise<DispatchResult> {
    const { value, outcome } = await this.route(ctx);
    const r = await this.toResult(value, ctx, outcome.candidate);
    return { ...r, outcome, headers: (value as { headers?: Headers }).headers };
  }
}

const done = Promise.resolve({ ok: true });

export class ChatHandler extends RoutedHandler<'chat', 'chat'> {
  protected readonly protocolOp = 'chat' as const;
  protected override extraTags(op: Operation<'chat'>): Tag[] {
    return CHAT_REQUIREMENTS.filter((r) => r.when(op.payload)).map((r) => r.tag);
  }
  protected toResult(v: OpResult<'chat'>, ctx: GateContext): DispatchResult {
    const u = v.completion.usage;
    const usage: Measure = u ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, reported: true } : { inputTokens: ctx.predicted?.inputTokens ?? 0, outputTokens: 0 };
    return { body: v.completion, completion: done, usage };
  }
}

/**
 * Streaming chat. The first chunk is pulled inside the router's attempt (so failures before the first
 * byte fall back to the next candidate); usage is taken from the stream or estimated from streamed text,
 * and `completion` resolves when the relay ends so post-stages settle then.
 */
export class ChatStreamHandler extends RoutedHandler<'chat-stream', 'chat-stream'> {
  protected readonly protocolOp = 'chat-stream' as const;
  protected override extraTags(op: Operation<'chat-stream'>): Tag[] {
    return CHAT_REQUIREMENTS.filter((r) => r.when(op.payload)).map((r) => r.tag);
  }
  protected toResult(): DispatchResult {
    throw new Error('unreachable');
  }

  override async handle(ctx: GateContext): Promise<DispatchResult> {
    type Opened = { first: IteratorResult<ChatChunk>; it: AsyncIterator<ChatChunk>; headers: Headers; latencyMs: number };
    const op = ctx.op as Operation<'chat-stream'>;
    const { value, outcome } = await this.deps.router.execute<Opened>(
      op.requestedModel,
      { op: 'chat-stream', tags: [...OPERATION_TAGS['chat-stream'], ...this.extraTags(op)], estTokens: ctx.capacityTokens, promptTokens: ctx.predicted?.inputTokens ?? 0 },
      async (c) => {
        const r = await c.protocol.chatStream(op.payload, { provider: c.provider, key: c.key, model: c.model.id, signal: op.context.signal, fetch: this.deps.fetch, timeoutMs: this.deps.timeoutMs, streamIdleTimeoutMs: this.deps.streamIdleTimeoutMs, firstByteTimeoutMs: this.deps.firstByteTimeoutMs, clock: this.deps.clock });
        const it = r.chunks[Symbol.asyncIterator]();
        const first = await it.next();
        return { first, it, headers: r.headers, latencyMs: r.latencyMs };
      },
      { sessionId: op.requirements.sessionId, privacy: ctx.privacy, tier: ctx.tier, freeFallback: ctx.freeFallback, signal: op.context.signal, requireTags: ctx.requireTags, reservation: ctx.reservation, latencyOf: (v) => v.latencyMs },
    );
    const promptTokens = ctx.predicted?.inputTokens ?? 0;
    let resolveDone!: (v: { ok: boolean; error?: string }) => void;
    const completion = new Promise<{ ok: boolean; error?: string }>((r) => (resolveDone = r));
    const result: DispatchResult = { body: undefined, completion, outcome, headers: value.headers, usage: { inputTokens: promptTokens, outputTokens: 0 } };
    async function* relay(): AsyncGenerator<ChatChunk> {
      let chars = 0;
      let ok = false;
      let error: string | undefined;
      const seen = (ch: ChatChunk) => {
        if (ch.usage) result.usage = { inputTokens: ch.usage.prompt_tokens, outputTokens: ch.usage.completion_tokens, reported: true };
        for (const choice of ch.choices ?? []) {
          chars += (choice.delta?.content ?? '').length;
          for (const tc of choice.delta?.tool_calls ?? []) chars += (tc.function?.arguments ?? '').length;
        }
      };
      try {
        if (!value.first.done) {
          seen(value.first.value);
          yield value.first.value;
        }
        for (;;) {
          const n = await value.it.next();
          if (n.done) break;
          seen(n.value);
          yield n.value;
        }
        ok = true;
      } catch (err) {
        error = (err as Error).message;
        throw err;
      } finally {
        if (!ok && !error) await value.it.return?.();
        if (!result.usage?.reported) result.usage = { inputTokens: promptTokens, outputTokens: Math.ceil(chars / 4) };
        resolveDone({ ok, error });
      }
    }
    result.stream = relay();
    return result;
  }
}

export class EmbeddingsHandler extends RoutedHandler<'embeddings', 'embeddings'> {
  protected readonly protocolOp = 'embeddings' as const;
  protected toResult(v: OpResult<'embeddings'>, ctx: GateContext): DispatchResult {
    const tokens = v.response.usage?.total_tokens;
    return { body: v.response, completion: done, usage: { inputTokens: tokens ?? ctx.predicted?.inputTokens ?? 0, outputTokens: 0, embedding: true, reported: tokens !== undefined } };
  }
}

/** Converts image data to the caller's requested format: inline base64, or a signed suprov URL. */
function renderImages(data: ImageData[], ctx: GateContext, artifacts: ArtifactStore, format: string | undefined): ImageData[] {
  const origin = ctx.op.context.origin;
  const toUrl = format === 'url' && origin;
  return data.map((d) => {
    if (!toUrl || !d.b64_json) return { ...(d.b64_json ? { b64_json: d.b64_json } : { url: d.url }), ...(d.revised_prompt ? { revised_prompt: d.revised_prompt } : {}) };
    const mime = d.mime ?? 'image/png';
    const url = artifacts.publish({ filename: `image.${mime.split('/')[1]}`, mime, kind: 'image', data: Buffer.from(d.b64_json, 'base64') }, origin);
    return { url, ...(d.revised_prompt ? { revised_prompt: d.revised_prompt } : {}) };
  });
}

function imageMeasure(ctx: GateContext, count: number): Measure {
  return { ...(ctx.predicted ?? { inputTokens: 0, outputTokens: 0 }), images: count, reported: true };
}

export class ImageGenerationHandler extends RoutedHandler<'image-generation', 'image-generation'> {
  protected readonly protocolOp = 'image-generation' as const;
  protected toResult(v: OpResult<'image-generation'>, ctx: GateContext): DispatchResult {
    const op = ctx.op as Operation<'image-generation'>;
    const data = renderImages(v.response.data, ctx, this.deps.artifacts, op.payload.response_format);
    return { body: { created: v.response.created, data }, completion: done, usage: imageMeasure(ctx, data.length) };
  }
}

export class ImageEditHandler extends RoutedHandler<'image-edit', 'image-edit'> {
  protected readonly protocolOp = 'image-edit' as const;
  protected toResult(v: OpResult<'image-edit'>, ctx: GateContext): DispatchResult {
    const op = ctx.op as Operation<'image-edit'>;
    const data = renderImages(v.response.data, ctx, this.deps.artifacts, op.payload.response_format);
    return { body: { created: v.response.created, data }, completion: done, usage: imageMeasure(ctx, data.length) };
  }
}

/** OpenAI response formats for transcription; each renders the normalised transcript. */
const TRANSCRIPT_FORMATS: Record<string, (r: OpResult<'audio-transcription'>['response']) => { body: unknown; contentType?: string }> = {
  json: (r) => ({ body: { text: r.text } }),
  verbose_json: (r) => ({ body: { task: 'transcribe', language: r.language, duration: r.duration, text: r.text } }),
  text: (r) => ({ body: r.text, contentType: 'text/plain; charset=utf-8' }),
};

export class TranscriptionHandler extends RoutedHandler<'audio-transcription', 'audio-transcription'> {
  protected readonly protocolOp = 'audio-transcription' as const;
  protected toResult(v: OpResult<'audio-transcription'>, ctx: GateContext): DispatchResult {
    const op = ctx.op as Operation<'audio-transcription'>;
    const render = TRANSCRIPT_FORMATS[op.payload.response_format ?? 'json'] ?? TRANSCRIPT_FORMATS.json;
    const out = render(v.response);
    const seconds = v.durationSec ?? ctx.predicted?.seconds ?? 0;
    return { ...out, completion: done, usage: { inputTokens: 0, outputTokens: Math.ceil(v.response.text.length / 4), seconds, requests: 1, reported: v.durationSec !== undefined } };
  }
}

export class SpeechHandler extends RoutedHandler<'speech', 'speech'> {
  protected readonly protocolOp = 'speech' as const;
  protected toResult(v: OpResult<'speech'>, ctx: GateContext): DispatchResult {
    return { body: v.audio, contentType: v.contentType, completion: done, usage: { ...(ctx.predicted ?? { inputTokens: 0, outputTokens: 0 }), reported: true } };
  }
}

/** Lists virtual models and every routable model with its tags (optionally filtered by tag). */
export class ModelsHandler implements ModalityHandler {
  constructor(private readonly deps: HandlerDeps) {}
  async handle(ctx: GateContext): Promise<DispatchResult> {
    const op = ctx.op as Operation<'models'>;
    const now = Math.floor(Date.now() / 1000);
    const want = op.payload.tags ?? [];
    const routable = this.deps.router.listRoutableModels().filter((m) => want.every((t) => m.tags.includes(t)));
    const data = [
      ...this.deps.virtualModels().list().map((v) => ({ id: v.id, object: 'model', created: now, owned_by: 'suprov', description: v.description, ...(v.require.length ? { tags: v.require } : {}) })),
      ...routable.map((m) => ({
        id: m.id,
        object: 'model',
        created: now,
        owned_by: m.provider.id,
        capabilities: m.model.capabilities,
        tags: m.tags,
        ...(m.model.contextWindow ? { context_window: m.model.contextWindow } : {}),
      })),
    ];
    const allowed = this.deps.filterModels ? new Set(this.deps.filterModels(op.claims, data.map((m) => m.id))) : undefined;
    return { body: { object: 'list', data: allowed ? data.filter((m) => allowed.has(m.id)) : data }, completion: done };
  }
}

export { modelTags };
export type { Artifact };
