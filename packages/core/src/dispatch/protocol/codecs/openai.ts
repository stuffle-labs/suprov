import type { ChatChunk, ChatCompletion, EmbeddingsResponse } from '../../../types.js';
import type { ImageEditRequest, ImageGenerationRequest, SpeechRequest, TranscriptionRequest } from '../../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { UpstreamError, type ProtocolContext } from '../types.js';
import { blobOf } from './util.js';

/** OpenAI-compatible chat (non-streaming). */
export class OpenAIChatCodec implements OperationCodec<'chat'> {
  readonly id = 'openai-chat';
  readonly op = 'chat' as const;
  async run(req: Parameters<OperationCodec<'chat'>['run']>[0], ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat'>> {
    const body = parts.decorate({ ...req, model: ctx.model }, ctx);
    delete body.stream;
    delete body.stream_options;
    const { res, latencyMs, body: completion } = await parts.transport.json<ChatCompletion>('chat', ctx, { body });
    if (!completion || !Array.isArray(completion.choices)) throw new UpstreamError('upstream returned a malformed completion', 'server', res.status, res.headers, completion);
    completion.object = 'chat.completion';
    return { status: res.status, headers: res.headers, latencyMs, completion };
  }
}

/** OpenAI-compatible streaming chat; tolerates servers that ignore `stream: true` and answer JSON. */
export class OpenAIChatStreamCodec implements OperationCodec<'chat-stream'> {
  readonly id = 'openai-chat-stream';
  readonly op = 'chat-stream' as const;
  async run(req: Parameters<OperationCodec<'chat-stream'>['run']>[0], ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat-stream'>> {
    const body = parts.decorate({ ...req, model: ctx.model, stream: true }, ctx);
    if (parts.quirks.streamUsage !== false) body.stream_options = { ...((req.stream_options as object) ?? {}), include_usage: true };
    else delete body.stream_options;
    const endpoint = parts.transport.hasEndpoint('chat-stream', ctx) ? 'chat-stream' : 'chat';
    const { res, latencyMs } = await parts.transport.send(endpoint, ctx, { body, accept: parts.stream.accept, stream: true });
    if (!res.body) throw new UpstreamError('upstream returned no body', 'server', res.status, res.headers);
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      return { status: res.status, headers: res.headers, latencyMs, chunks: completionToChunks((await res.json()) as ChatCompletion) };
    }
    const events = parts.stream.decode(res.body);
    async function* gen(): AsyncGenerator<ChatChunk> {
      for await (const ev of events) {
        if (ev.data === '[DONE]') return;
        if (!ev.data || typeof ev.data !== 'object') continue;
        const chunk = ev.data as ChatChunk & { error?: unknown };
        if (chunk.error) throw new UpstreamError(`upstream stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`, 'server');
        chunk.object = 'chat.completion.chunk';
        if (!Array.isArray(chunk.choices)) chunk.choices = [];
        yield chunk;
      }
    }
    return { status: res.status, headers: res.headers, latencyMs, chunks: gen() };
  }
}

export async function* completionToChunks(c: ChatCompletion): AsyncGenerator<ChatChunk> {
  const base = { id: c.id, object: 'chat.completion.chunk' as const, created: c.created, model: c.model };
  for (const ch of c.choices) {
    const delta: ChatChunk['choices'][number]['delta'] = { role: 'assistant' };
    if (ch.message.content) delta.content = ch.message.content;
    if (ch.message.tool_calls?.length) {
      delta.tool_calls = ch.message.tool_calls.map((t, index) => ({ index, id: t.id, type: 'function', function: { name: t.function.name, arguments: t.function.arguments } }));
    }
    yield { ...base, choices: [{ index: ch.index, delta, finish_reason: null }] };
    yield { ...base, choices: [{ index: ch.index, delta: {}, finish_reason: ch.finish_reason ?? 'stop' }] };
  }
  if (c.usage) yield { ...base, choices: [], usage: c.usage };
}

export class OpenAIEmbeddingsCodec implements OperationCodec<'embeddings'> {
  readonly id = 'openai-embeddings';
  readonly op = 'embeddings' as const;
  async run(req: Parameters<OperationCodec<'embeddings'>['run']>[0], ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'embeddings'>> {
    const { res, latencyMs, body } = await parts.transport.json<EmbeddingsResponse>('embeddings', ctx, { body: parts.decorate({ ...req, model: ctx.model }, ctx) });
    return { status: res.status, headers: res.headers, latencyMs, response: body };
  }
}

const IMAGE_FIELDS = ['prompt', 'n', 'size', 'quality', 'style', 'response_format', 'user', 'background', 'output_format', 'moderation'] as const;

export class OpenAIImagesCodec implements OperationCodec<'image-generation'> {
  readonly id = 'openai-images';
  readonly op = 'image-generation' as const;
  async run(req: ImageGenerationRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-generation'>> {
    const body: Record<string, unknown> = { model: ctx.model };
    for (const f of IMAGE_FIELDS) if (req[f] !== undefined) body[f] = req[f];
    const { res, latencyMs, body: out } = await parts.transport.json<{ created?: number; data?: Array<Record<string, string>>; usage?: Record<string, number> }>('images', ctx, { body: parts.decorate(body, ctx) });
    return { status: res.status, headers: res.headers, latencyMs, response: { created: out.created ?? Math.floor(Date.now() / 1000), data: out.data ?? [], usage: out.usage } };
  }
}

export class OpenAIImageEditCodec implements OperationCodec<'image-edit'> {
  readonly id = 'openai-image-edit';
  readonly op = 'image-edit' as const;
  async run(req: ImageEditRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-edit'>> {
    const form = new FormData();
    form.set('model', ctx.model);
    form.set('image', blobOf(req.image), req.image.filename ?? 'image.png');
    if (req.mask) form.set('mask', blobOf(req.mask), req.mask.filename ?? 'mask.png');
    for (const f of IMAGE_FIELDS) if (req[f] !== undefined) form.set(f, String(req[f]));
    const { res, latencyMs, body: out } = await parts.transport.json<{ created?: number; data?: Array<Record<string, string>> }>('images-edit', ctx, { body: form });
    return { status: res.status, headers: res.headers, latencyMs, response: { created: out.created ?? Math.floor(Date.now() / 1000), data: out.data ?? [] } };
  }
}

export class OpenAITranscriptionCodec implements OperationCodec<'audio-transcription'> {
  readonly id = 'openai-transcription';
  readonly op = 'audio-transcription' as const;
  async run(req: TranscriptionRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'audio-transcription'>> {
    const form = new FormData();
    form.set('model', ctx.model);
    form.set('file', blobOf(req.file), req.file.filename ?? 'audio');
    form.set('response_format', 'verbose_json');
    for (const f of ['language', 'prompt', 'temperature'] as const) if (req[f] !== undefined) form.set(f, String(req[f]));
    const { res, latencyMs, body } = await parts.transport.json<{ text: string; language?: string; duration?: number }>('transcriptions', ctx, { body: form });
    return { status: res.status, headers: res.headers, latencyMs, response: { text: body.text ?? '', language: body.language, duration: body.duration }, durationSec: body.duration };
  }
}

export class OpenAISpeechCodec implements OperationCodec<'speech'> {
  readonly id = 'openai-speech';
  readonly op = 'speech' as const;
  async run(req: SpeechRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'speech'>> {
    const { res, latencyMs } = await parts.transport.send('speech', ctx, { body: parts.decorate({ ...req, model: ctx.model }, ctx), accept: '*/*' });
    const audio = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, latencyMs, audio, contentType: res.headers.get('content-type') ?? 'audio/mpeg' };
  }
}
