import type { AnyOperation, OperationKind } from '../operation.js';
import type { ChatRequest } from '../../types.js';
import { estimateEmbeddingTokens, requestedOutputTokens } from './estimate.js';
import { parseSize } from '../../dispatch/protocol/codecs/util.js';

/** Units an operation consumes, predicted before dispatch and measured after. */
export interface Measure {
  /** Prompt/input tokens (text and embeddings). */
  inputTokens: number;
  /** Completion/output tokens. */
  outputTokens: number;
  images?: number;
  /** Megapixels per image (resolution factor for per-image pricing). */
  megapixels?: number;
  /** Seconds of audio processed or produced. */
  seconds?: number;
  /** Characters synthesised (TTS). */
  characters?: number;
  requests?: number;
  /** Embedding inputs are priced at the embedding reference rate. */
  embedding?: boolean;
  /** True when the provider reported usage (false: the gate's estimate). */
  reported?: boolean;
}

/** Turns text into a token count. chars/4 by default; swap in a real tokenizer per deployment. */
export interface Tokenizer {
  readonly id: string;
  count(text: string): number;
}

export class CharsPerTokenTokenizer implements Tokenizer {
  readonly id: string;
  constructor(private readonly charsPerToken = 4) {
    this.id = `chars/${charsPerToken}`;
  }
  count(text: string): number {
    return Math.ceil(text.length / this.charsPerToken);
  }
}

/** Predicts consumption for one operation kind. */
export interface TokenCounter {
  /** Tokens to check against capacity (input + expected output for text). */
  predict(op: AnyOperation): Measure;
}

const IMAGE_INPUT_TOKENS = 765;
const zero = (): Measure => ({ inputTokens: 0, outputTokens: 0 });

export class ChatTokenCounter implements TokenCounter {
  constructor(private readonly tokenizer: Tokenizer) {}
  promptTokens(req: ChatRequest): number {
    let tokens = 0;
    let images = 0;
    for (const m of req.messages ?? []) {
      tokens += 1;
      const content = m.content;
      if (typeof content === 'string') tokens += this.tokenizer.count(content);
      else if (Array.isArray(content)) {
        for (const p of content) {
          if (p.type === 'text') tokens += this.tokenizer.count(p.text ?? '');
          else if (p.type === 'image_url' || p.type === 'image') images++;
        }
      }
      if (m.tool_calls) tokens += this.tokenizer.count(JSON.stringify(m.tool_calls));
    }
    if (req.tools?.length) tokens += this.tokenizer.count(JSON.stringify(req.tools));
    return tokens + images * IMAGE_INPUT_TOKENS;
  }
  predict(op: AnyOperation): Measure {
    const req = op.payload as ChatRequest;
    return { inputTokens: this.promptTokens(req), outputTokens: requestedOutputTokens(req), requests: 1 };
  }
}

export class EmbeddingsTokenCounter implements TokenCounter {
  predict(op: AnyOperation): Measure {
    return { inputTokens: estimateEmbeddingTokens(op.payload as never), outputTokens: 0, requests: 1, embedding: true };
  }
}

/** Images × resolution (megapixels). */
export class ImageCounter implements TokenCounter {
  predict(op: AnyOperation): Measure {
    const p = op.payload as { n?: number; size?: string; prompt?: string };
    const { width, height } = parseSize(p.size);
    return { inputTokens: Math.ceil((p.prompt ?? '').length / 4), outputTokens: 0, images: Math.max(1, p.n ?? 1), megapixels: (width * height) / 1_000_000, requests: 1 };
  }
}

/** Audio seconds: estimated from upload size at a conservative 16 kB/s until the provider reports duration. */
export class AudioSecondsCounter implements TokenCounter {
  constructor(private readonly bytesPerSecond = 16_000) {}
  predict(op: AnyOperation): Measure {
    const bytes = op.context.uploads.reduce((n, u) => n + u.data.length, 0);
    return { ...zero(), seconds: Math.ceil(bytes / this.bytesPerSecond), requests: 1 };
  }
}

export class SpeechCharsCounter implements TokenCounter {
  predict(op: AnyOperation): Measure {
    const input = (op.payload as { input?: string }).input ?? '';
    return { ...zero(), characters: input.length, seconds: Math.ceil(input.length / 15), requests: 1 };
  }
}

export class RequestCounter implements TokenCounter {
  predict(): Measure {
    return { ...zero(), requests: 1 };
  }
}

/** Counter per operation kind, selected by map lookup. */
export function defaultTokenCounters(tokenizer: Tokenizer = new CharsPerTokenTokenizer()): Map<OperationKind, TokenCounter> {
  const chat = new ChatTokenCounter(tokenizer);
  const images = new ImageCounter();
  return new Map<OperationKind, TokenCounter>([
    ['chat', chat],
    ['chat-stream', chat],
    ['embeddings', new EmbeddingsTokenCounter()],
    ['image-generation', images],
    ['image-edit', images],
    ['audio-transcription', new AudioSecondsCounter()],
    ['speech', new SpeechCharsCounter()],
    ['workflow', new RequestCounter()],
    ['workflow-status', new RequestCounter()],
    ['video-generation', new RequestCounter()],
    ['video-status', new RequestCounter()],
    ['video-cancel', new RequestCounter()],
    ['models', new RequestCounter()],
  ]);
}

/** Capacity units a measure consumes against token budgets (non-text work counts by request only). */
export function capacityTokens(m: Measure): number {
  return m.inputTokens + m.outputTokens;
}
