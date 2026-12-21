import type { ProviderSpec, Quirks } from '../../catalogue/schema.js';
import type { HeaderSnapshot } from '../../capacity/headers.js';
import type { ChatChunk, ChatCompletion, EmbeddingsResponse, ProviderKey } from '../../types.js';
import type { Clock } from '../../util/time.js';

export interface ProtocolContext {
  provider: ProviderSpec;
  key: ProviderKey;
  /** Concrete upstream model id ('' for model-independent calls such as listing). */
  model: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Streaming: longest silence between chunks before the stream fails with a timeout (default 60 s). */
  streamIdleTimeoutMs?: number;
  /** Longest wait for the first byte (buffered: response headers; stream: headers and first chunk). Default 25 s. */
  firstByteTimeoutMs?: number;
  /** Apply firstByteTimeoutMs to buffered (non-streaming) calls too (config `bufferedFirstByteTimeout`). */
  bufferedFirstByte?: boolean;
  fetch?: typeof fetch;
  clock?: Clock;
}

export interface UpstreamMeta {
  status: number;
  headers: Headers;
  /** Wall time to response headers. */
  latencyMs: number;
}

export interface ChatResult extends UpstreamMeta {
  completion: ChatCompletion;
}

export interface ChatStreamResult extends UpstreamMeta {
  chunks: AsyncIterable<ChatChunk>;
}

export interface EmbeddingsResult extends UpstreamMeta {
  response: EmbeddingsResponse;
}

export interface ListModelsResult extends UpstreamMeta {
  /** Model ids the provider listed (empty when the API has no listing). */
  models: string[];
  /** False when the API has no model listing (only the credential was checked). */
  listed: boolean;
  /** Facts the listing reported per id (kind, context window, …). */
  facts?: Record<string, import('../../models/describe.js').ModelFacts>;
  /** What the listing means, when the strategy knows (tiered discovery); otherwise the catalogue `listing` decides. */
  scope?: 'callable' | 'catalogue';
}

export interface ImageData {
  b64_json?: string;
  url?: string;
  revised_prompt?: string;
  mime?: string;
}

export interface ImagesResult extends UpstreamMeta {
  response: { created: number; data: ImageData[]; usage?: Record<string, number> };
}

export interface TranscriptionResult extends UpstreamMeta {
  response: { text: string; language?: string; duration?: number; [k: string]: unknown };
  durationSec?: number;
}

export interface SpeechResult extends UpstreamMeta {
  audio: Uint8Array;
  contentType: string;
}

export interface Artifact {
  filename: string;
  mime: string;
  kind: 'image' | 'video' | 'audio' | 'file';
  data: Uint8Array;
}

/** An upstream video job as the protocol sees it (normalised from the provider's job object). */
export interface VideoJob {
  /** Upstream job id. */
  id: string;
  status: 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  progress?: number;
  error?: string;
}

export interface VideoJobResult extends UpstreamMeta {
  job: VideoJob;
  /** The finished clip, when requested and the job completed. */
  content?: Artifact;
}

export interface WorkflowResult extends UpstreamMeta {
  runId: string;
  artifacts: Artifact[];
}

/** Quota hints extracted from provider-specific error bodies (e.g. Gemini RetryInfo / QuotaFailure). */
export interface QuotaHint {
  retryAfterMs?: number;
  /** Which window was exhausted, if the provider says so. */
  window?: 'minute' | 'day' | 'month' | 'unknown';
  message?: string;
}

export type FailureKind = 'network' | 'timeout' | 'rate_limit' | 'server' | 'auth' | 'client' | 'not_supported' | 'quota';

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    readonly status: number = 0,
    readonly headers: Headers = new Headers(),
    readonly body?: unknown,
    readonly quotaHint?: QuotaHint,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }

  /** Whether trying another candidate makes sense. Client errors (bad request) do not. */
  get retryable(): boolean {
    return this.kind !== 'client';
  }
}

/** A request about to be sent. Auth strategies mutate headers/url (SigV4 needs the final body). */
export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array | FormData;
}

export interface AuthContext {
  provider: ProviderSpec;
  key: ProviderKey;
  options: Record<string, string | number | boolean>;
  fetch: typeof fetch;
  now: number;
}

/** Attaches credentials to an outgoing request. */
export interface AuthStrategy {
  readonly id: string;
  /** Whether a key secret is mandatory (unless the provider marks auth optional). */
  readonly needsSecret: boolean;
  apply(req: HttpRequest, ctx: AuthContext): Promise<void> | void;
}

/** Resolves an endpoint name (chat, embeddings, images…) into an absolute URL. */
export interface EndpointResolver {
  url(endpoint: string, ctx: ProtocolContext, vars?: Record<string, string>): string;
}

/** Reads quota signals from response headers, error bodies and (optionally) a queue endpoint. */
export interface QuotaSignalReader {
  readonly id: string;
  fromHeaders?(headers: Headers, now: number): HeaderSnapshot | undefined;
  fromError?(status: number, body: unknown): QuotaHint | undefined;
}

/** Maps a failed upstream response to a failure kind. */
export interface ErrorClassifier {
  readonly id: string;
  classify(status: number, body: unknown, headers: Headers): FailureKind;
}

/** Normalised view of the declarative quirks a provider YAML may declare. */
export type QuirkSet = Quirks;
