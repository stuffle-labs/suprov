import type { ProviderSpec, Quirks } from '../../catalogue/schema.js';
import type {
  ImageEditRequest,
  ImageGenerationRequest,
  SpeechRequest,
  TranscriptionRequest,
  VideoGenerationRequest,
  WorkflowRunRequest,
} from '../../gate/operation.js';
import type { ChatRequest, EmbeddingsRequest } from '../../types.js';
import type { RequestDecorator } from './decorators.js';
import type { StreamDecoder } from './stream.js';
import type { ToolCallCodec } from './tools.js';
import type { Transport } from './transport.js';
import {
  UpstreamError,
  type ChatResult,
  type ChatStreamResult,
  type EmbeddingsResult,
  type ImagesResult,
  type ListModelsResult,
  type ProtocolContext,
  type QuotaSignalReader,
  type SpeechResult,
  type TranscriptionResult,
  type VideoJobResult,
  type WorkflowResult,
} from './types.js';

/** Request/response types of every operation a protocol may implement. */
export interface ProtocolOps {
  chat: [ChatRequest, ChatResult];
  'chat-stream': [ChatRequest, ChatStreamResult];
  embeddings: [EmbeddingsRequest, EmbeddingsResult];
  'image-generation': [ImageGenerationRequest, ImagesResult];
  'image-edit': [ImageEditRequest, ImagesResult];
  'audio-transcription': [TranscriptionRequest, TranscriptionResult];
  speech: [SpeechRequest, SpeechResult];
  workflow: [WorkflowRunRequest, WorkflowResult];
  'video-generation': [VideoGenerationRequest, VideoJobResult];
  /** Upstream job id → its current state; with `withContent`, a finished clip's bytes too. */
  'video-status': [{ jobId: string; withContent?: boolean }, VideoJobResult];
  'video-cancel': [{ jobId: string }, VideoJobResult];
  models: [undefined, ListModelsResult];
}
export type ProtocolOp = keyof ProtocolOps;
export type OpRequest<K extends ProtocolOp> = ProtocolOps[K][0];
export type OpResult<K extends ProtocolOp> = ProtocolOps[K][1];

/** The small parts a protocol is composed from; codecs receive them instead of inheriting behaviour. */
export interface ProtocolParts {
  provider: ProviderSpec;
  transport: Transport;
  stream: StreamDecoder;
  tools: ToolCallCodec;
  quota: QuotaSignalReader[];
  quirks: Quirks;
  /** Request body decorators built from `quirks` (drop, rename, inject). */
  decorate: RequestDecorator;
  /** Maps listed model ids (e.g. strips `models/`). */
  mapModelIds: (ids: string[]) => string[];
  /** Upstream model id for a catalogue model id (applies `quirks.modelTemplate`). */
  upstreamModel: (id: string) => string;
}

/** Implements one operation for one wire format. */
export interface OperationCodec<K extends ProtocolOp = ProtocolOp> {
  readonly id: string;
  readonly op: K;
  run(req: OpRequest<K>, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<K>>;
}

export type AnyCodec = { [K in ProtocolOp]: OperationCodec<K> }[ProtocolOp];

/**
 * A provider protocol: a declarative composition of parts plus the operation codecs it supports.
 * Built by ProtocolFactory from the provider YAML; callers ask `supports(op)` — a capability — never
 * which provider or api style they are talking to.
 */
export class Protocol {
  constructor(
    readonly id: string,
    readonly parts: ProtocolParts,
    private readonly codecs: Map<ProtocolOp, AnyCodec>,
    readonly unsupportedReason?: string,
    /** Model-scoped protocols (catalogue `modelRoutes`), first match wins; discovery never routes. */
    private readonly routes: Array<{ matches: (model: string) => boolean; protocol: Protocol }> = [],
  ) {}

  /** The protocol that serves `model`: a matching model route, else this one. */
  forModel(model: string): Protocol {
    return (model && this.routes.find((r) => r.matches(model))?.protocol) || this;
  }

  /** False when the protocol cannot serve any inference operation (catalogued but unimplemented). */
  get supported(): boolean {
    return [...this.codecs.keys()].some((k) => k !== 'models');
  }

  supports(op: ProtocolOp): boolean {
    return this.codecs.has(op);
  }

  /** Id of the model-listing codec (the provider's discovery strategy); `none` when the API has no listing. */
  get discovery(): string {
    return this.codecs.get('models')?.id ?? 'none';
  }

  operations(): ProtocolOp[] {
    return [...this.codecs.keys()];
  }

  async run<K extends ProtocolOp>(op: K, req: OpRequest<K>, ctx: ProtocolContext): Promise<OpResult<K>> {
    const routed = op === 'models' ? this : this.forModel(ctx.model);
    if (routed !== this) return routed.run(op, req, ctx);
    const codec = this.codecs.get(op) as OperationCodec<K> | undefined;
    if (!codec) throw new UpstreamError(`${this.id}: not yet supported${this.unsupportedReason ? ` — ${this.unsupportedReason}` : ` (${op})`}`, 'not_supported', 501);
    return codec.run(req, { ...ctx, model: ctx.model ? this.parts.upstreamModel(ctx.model) : ctx.model }, this.parts);
  }

  chat(req: ChatRequest, ctx: ProtocolContext): Promise<ChatResult> {
    return this.run('chat', req, ctx);
  }

  chatStream(req: ChatRequest, ctx: ProtocolContext): Promise<ChatStreamResult> {
    return this.run('chat-stream', req, ctx);
  }

  embeddings(req: EmbeddingsRequest, ctx: ProtocolContext): Promise<EmbeddingsResult> {
    return this.run('embeddings', req, ctx);
  }

  listModels(ctx: Omit<ProtocolContext, 'model'>): Promise<ListModelsResult> {
    return this.run('models', undefined, { ...ctx, model: '' });
  }
}
