import type { Tag } from '../catalogue/schema.js';
import type { ChatRequest, EmbeddingsRequest, PrivacyMode } from '../types.js';

/** Every inbound operation the gateway serves. Each kind has exactly one ModalityHandler. */
export const OPERATION_KINDS = [
  'chat',
  'chat-stream',
  'embeddings',
  'image-generation',
  'image-edit',
  'audio-transcription',
  'speech',
  'models',
  'workflow',
  'workflow-status',
  'video-generation',
  'video-status',
  'video-cancel',
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/** Name used in usage records and legacy edition hooks (streaming and non-streaming chat share one). */
const LEGACY_ENDPOINT: Partial<Record<OperationKind, string>> = { 'chat-stream': 'chat' };
export function legacyEndpoint(kind: OperationKind): string {
  return LEGACY_ENDPOINT[kind] ?? kind;
}

/** A binary input (image, mask, audio) as received from the caller. */
export interface UploadedFile {
  field: string;
  filename?: string;
  /** Media type the caller declared; the gate trusts only the sniffed type. */
  declaredType?: string;
  /** Type established by magic-byte sniffing in InputSafetyStage. */
  sniffedType?: string;
  /** What the operation expects this upload to be. */
  expect: 'image' | 'audio';
  data: Uint8Array;
}

export interface ImageGenerationRequest {
  model: string;
  prompt: string;
  n?: number;
  size?: string;
  quality?: string;
  style?: string;
  response_format?: 'b64_json' | 'url';
  negative_prompt?: string;
  seed?: number;
  steps?: number;
  user?: string;
  [k: string]: unknown;
}

export interface ImageEditRequest extends ImageGenerationRequest {
  image: UploadedFile;
  mask?: UploadedFile;
}

export interface TranscriptionRequest {
  model: string;
  file: UploadedFile;
  language?: string;
  prompt?: string;
  response_format?: 'json' | 'text' | 'verbose_json' | 'srt' | 'vtt';
  temperature?: number;
}

export interface SpeechRequest {
  model: string;
  input: string;
  voice?: string;
  response_format?: string;
  speed?: number;
}

export interface WorkflowRunRequest {
  /** `provider/template`, a bare template name or a virtual model. */
  model: string;
  inputs: Record<string, string | number | boolean>;
  /** Caller-supplied API-format graph; refused unless `allowCustomWorkflows`. */
  workflow?: Record<string, unknown>;
  image?: UploadedFile;
  wait?: boolean;
}

export interface WorkflowStatusRequest {
  runId: string;
}

/** OpenAI-style video job request (`POST /v1/videos`). Typed parameters only; nothing here is executed. */
export interface VideoGenerationRequest {
  model: string;
  prompt: string;
  size?: string;
  /** Clip length in seconds. */
  seconds?: number;
  fps?: number;
  seed?: number;
  negative_prompt?: string;
}

/** `GET /v1/videos/:id` and `POST /v1/videos/:id/cancel`: the suprov job id. */
export interface VideoJobRequest {
  jobId: string;
}

export interface ModelsRequest {
  /** Optional tag filter for the listing. */
  tags?: Tag[];
}

export interface OperationPayloads {
  chat: ChatRequest;
  'chat-stream': ChatRequest;
  embeddings: EmbeddingsRequest;
  'image-generation': ImageGenerationRequest;
  'image-edit': ImageEditRequest;
  'audio-transcription': TranscriptionRequest;
  speech: SpeechRequest;
  models: ModelsRequest;
  workflow: WorkflowRunRequest;
  'workflow-status': WorkflowStatusRequest;
  'video-generation': VideoGenerationRequest;
  'video-status': VideoJobRequest;
  'video-cancel': VideoJobRequest;
}

export interface OperationRequirements {
  /** Tags every candidate model must carry (from the caller, e.g. `x-suprov-require`). */
  tags: Tag[];
  privacy?: PrivacyMode;
  sessionId?: string;
}

export interface OperationContext {
  /** Caller identity for rate limiting and usage attribution (`principal@ip`). */
  client: string;
  signal?: AbortSignal;
  receivedAt: number;
  /** Origin the caller reached suprov on; used to build signed artifact URLs. */
  origin?: string;
  /** Binary inputs, validated by InputSafetyStage. */
  uploads: UploadedFile[];
  /** URLs present in the payload, checked against SSRF rules by InputSafetyStage. */
  urls: string[];
  /** Approximate request size in bytes (for per-modality limits). */
  bytes: number;
}

/** The typed envelope every inbound call is turned into before it enters the gate. */
export interface Operation<K extends OperationKind = OperationKind> {
  id: string;
  kind: K;
  principal: string;
  claims: Record<string, unknown>;
  requestedModel: string;
  payload: OperationPayloads[K];
  requirements: OperationRequirements;
  context: OperationContext;
}

export type AnyOperation = { [K in OperationKind]: Operation<K> }[OperationKind];
