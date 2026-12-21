import type { ProviderSpec } from './catalogue/schema.js';

/** A credential for a provider. `secret` is only present on decrypted, in-memory copies. */
export interface ProviderKey {
  id: string;
  providerId: string;
  label: string;
  secret?: string;
  /** Non-secret extra fields (accountId, resource, region…) substituted into baseUrl placeholders. */
  fields: Record<string, string>;
  /** Auto-created entry for key-less (local/anonymous) providers. */
  implicit?: boolean;
  /** Overrides the catalogue baseUrl (e.g. a local runtime on a non-default port). */
  baseUrl?: string;
  createdAt?: number;
}

export interface MaskedKey {
  id: string;
  providerId: string;
  label: string;
  masked: string;
  fields: Record<string, string>;
  implicit?: boolean;
  createdAt?: number;
  lastValidation?: KeyValidation;
}

export interface KeyValidation {
  ok: boolean;
  checkedAt: number;
  status?: number;
  message: string;
  modelsFound?: number;
  quota?: unknown;
  /** Which step failed (auth, project, listing…) or `ok`, and what to do next (models/diagnosis.ts). */
  stage?: import('./models/diagnosis.js').KeyTestStage;
  hint?: string;
}

export type ChatRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export interface ChatContentPart {
  type: string;
  text?: string;
  image_url?: { url: string; detail?: string } | string;
  [k: string]: unknown;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  [k: string]: unknown;
}

export interface ToolDef {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean };
}

/** OpenAI-compatible chat request (unknown fields are passed through to OpenAI-style upstreams). */
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  tools?: ToolDef[];
  tool_choice?: unknown;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  user?: string;
  response_format?: unknown;
  [k: string]: unknown;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: 'assistant'; content: string | null; tool_calls?: ToolCall[]; [k: string]: unknown };
    finish_reason: string | null;
    [k: string]: unknown;
  }>;
  usage?: Usage;
  [k: string]: unknown;
}

export interface ChatChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: 'assistant';
      content?: string | null;
      tool_calls?: Array<{ index: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }>;
      [k: string]: unknown;
    };
    finish_reason: string | null;
    [k: string]: unknown;
  }>;
  usage?: Usage | null;
  [k: string]: unknown;
}

export interface EmbeddingsRequest {
  model: string;
  input: string | string[] | number[] | number[][];
  encoding_format?: 'float' | 'base64';
  dimensions?: number;
  user?: string;
  [k: string]: unknown;
}

export interface EmbeddingsResponse {
  object: 'list';
  data: Array<{ object: 'embedding'; index: number; embedding: number[] | string }>;
  model: string;
  usage?: { prompt_tokens: number; total_tokens: number };
}

/** A concrete routing target. */
export interface Candidate {
  provider: ProviderSpec;
  key: ProviderKey;
  model: string;
}

export type PrivacyMode = 'standard' | 'no-train' | 'local-only';
