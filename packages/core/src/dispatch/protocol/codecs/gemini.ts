import type { ChatChunk, ChatCompletion, ChatContentPart, ChatMessage, ChatRequest } from '../../../types.js';
import type { ImageGenerationRequest } from '../../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { genId, nowSec } from '../transport.js';
import { GeminiToolCodec, textOf, type ToolCallCodec } from '../tools.js';
import { UpstreamError, type ProtocolContext } from '../types.js';

type GPart = Record<string, unknown>;

function toParts(content: ChatMessage['content']): GPart[] {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  const out: GPart[] = [];
  for (const p of content as ChatContentPart[]) {
    if (p.type === 'text' && p.text) out.push({ text: p.text });
    else if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const m = url ? /^data:([^;]+);base64,(.*)$/.exec(url) : null;
      if (m) out.push({ inlineData: { mimeType: m[1], data: m[2] } });
      else if (url) out.push({ fileData: { fileUri: url } });
    }
  }
  return out;
}

/** OpenAI chat → Gemini `generateContent` body (native API; used for Vertex AI and AI Studio native). */
export function toGeminiRequest(req: ChatRequest, tools: ToolCallCodec = new GeminiToolCodec()): Record<string, unknown> {
  const system: string[] = [];
  const contents: Array<{ role: string; parts: GPart[] }> = [];
  const names = new Map<string, string>();
  const push = (role: string, parts: GPart[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const byRole: Record<string, (m: ChatMessage) => void> = {
    system: (m) => system.push(textOf(m.content)),
    developer: (m) => system.push(textOf(m.content)),
    user: (m) => push('user', toParts(m.content)),
    assistant: (m) => {
      for (const tc of m.tool_calls ?? []) names.set(tc.id, tc.function.name);
      push('model', [...toParts(m.content), ...(tools.encodeCalls(m.tool_calls ?? []) as GPart[])]);
    },
    tool: (m) => push('user', [tools.encodeResult({ ...m, name: m.name ?? names.get(String(m.tool_call_id)) }) as GPart]),
  };
  for (const m of req.messages) byRole[m.role]?.(m);
  const generationConfig: Record<string, unknown> = {};
  const max = req.max_completion_tokens ?? req.max_tokens;
  if (max) generationConfig.maxOutputTokens = max;
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.top_p !== undefined) generationConfig.topP = req.top_p;
  if (req.stop) generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  const rf = req.response_format as { type?: string; json_schema?: { schema?: unknown } } | undefined;
  if (rf?.type === 'json_object' || rf?.type === 'json_schema') generationConfig.responseMimeType = 'application/json';
  if (rf?.json_schema?.schema) generationConfig.responseSchema = rf.json_schema.schema;
  return {
    contents,
    ...(system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] } } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    ...tools.encodeTools(req.tools, req.tool_choice),
  };
}

const FINISH: Record<string, string> = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter' };

function usageOf(u: any) {
  const p = u?.promptTokenCount ?? 0;
  const c = (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0);
  return { prompt_tokens: p, completion_tokens: c, total_tokens: u?.totalTokenCount ?? p + c };
}

export function fromGeminiResponse(r: any, model: string, tools: ToolCallCodec = new GeminiToolCodec()): ChatCompletion {
  const cand = r.candidates?.[0] ?? {};
  const parts: GPart[] = cand.content?.parts ?? [];
  const text = parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
  const toolCalls = tools.decodeCalls(parts);
  return {
    id: r.responseId ?? genId(),
    object: 'chat.completion',
    created: nowSec(),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls.length ? 'tool_calls' : (FINISH[cand.finishReason] ?? 'stop') }],
    usage: usageOf(r.usageMetadata),
  };
}

export class GeminiChatCodec implements OperationCodec<'chat'> {
  readonly id = 'gemini-chat';
  readonly op = 'chat' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat'>> {
    const { res, latencyMs, body } = await parts.transport.json('chat', ctx, { body: parts.decorate(toGeminiRequest(req, parts.tools), ctx) });
    return { status: res.status, headers: res.headers, latencyMs, completion: fromGeminiResponse(body, ctx.model, parts.tools) };
  }
}

export class GeminiChatStreamCodec implements OperationCodec<'chat-stream'> {
  readonly id = 'gemini-chat-stream';
  readonly op = 'chat-stream' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat-stream'>> {
    const { res, latencyMs } = await parts.transport.send('chat-stream', ctx, { body: parts.decorate(toGeminiRequest(req, parts.tools), ctx), accept: parts.stream.accept, stream: true });
    if (!res.body) throw new UpstreamError('no body', 'server', res.status, res.headers);
    const events = parts.stream.decode(res.body);
    const model = ctx.model;
    const tools = parts.tools;
    async function* gen(): AsyncGenerator<ChatChunk> {
      const base = { id: genId(), object: 'chat.completion.chunk' as const, created: nowSec(), model };
      let usage: ReturnType<typeof usageOf> | undefined;
      let finish: string | null = null;
      let toolIdx = 0;
      yield { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] };
      for await (const ev of events) {
        const d = ev.data as any;
        if (!d || typeof d !== 'object') continue;
        if (d.error) throw new UpstreamError(`gemini stream error: ${d.error.message ?? 'unknown'}`, 'server');
        const cand = d.candidates?.[0];
        const ps: GPart[] = cand?.content?.parts ?? [];
        const text = ps.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
        if (text) yield { ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] };
        const calls = tools.decodeCalls(ps);
        if (calls.length) {
          yield { ...base, choices: [{ index: 0, delta: { tool_calls: calls.map((c) => ({ index: toolIdx++, id: c.id, type: 'function' as const, function: c.function })) }, finish_reason: null }] };
          finish = 'tool_calls';
        }
        if (cand?.finishReason && finish !== 'tool_calls') finish = FINISH[cand.finishReason] ?? 'stop';
        if (d.usageMetadata) usage = usageOf(d.usageMetadata);
      }
      yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish ?? 'stop' }] };
      if (usage) yield { ...base, choices: [], usage };
    }
    return { status: res.status, headers: res.headers, latencyMs, chunks: gen() };
  }
}

/** Imagen via `:predict` (Gemini API and Vertex AI share the shape). */
export class ImagenCodec implements OperationCodec<'image-generation'> {
  readonly id = 'imagen';
  readonly op = 'image-generation' as const;
  async run(req: ImageGenerationRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-generation'>> {
    const aspect = ASPECT[req.size ?? ''] ?? '1:1';
    const body = { instances: [{ prompt: req.prompt, ...(req.negative_prompt ? { negativePrompt: req.negative_prompt } : {}) }], parameters: { sampleCount: req.n ?? 1, aspectRatio: aspect, ...(req.seed !== undefined ? { seed: req.seed, addWatermark: false } : {}) } };
    const { res, latencyMs, body: out } = await parts.transport.json<{ predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }> }>('images', ctx, { body });
    const data = (out.predictions ?? []).filter((p) => p.bytesBase64Encoded).map((p) => ({ b64_json: p.bytesBase64Encoded, mime: p.mimeType ?? 'image/png' }));
    if (!data.length) throw new UpstreamError('imagen returned no images (filtered?)', 'client', 400);
    return { status: res.status, headers: res.headers, latencyMs, response: { created: nowSec(), data } };
  }
}
const ASPECT: Record<string, string> = { '1024x1024': '1:1', '1792x1024': '16:9', '1024x1792': '9:16', '1536x1024': '3:2', '1024x1536': '2:3', '1280x896': '4:3', '896x1280': '3:4' };

/** Vertex AI text embeddings via `:predict` with `instances: [{ content }]`. */
export class VertexEmbeddingsCodec implements OperationCodec<'embeddings'> {
  readonly id = 'vertex-embeddings';
  readonly op = 'embeddings' as const;
  async run(req: import('../../../types.js').EmbeddingsRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'embeddings'>> {
    const inputs = Array.isArray(req.input) ? (req.input as unknown[]).map(String) : [String(req.input)];
    const { res, latencyMs, body } = await parts.transport.json<{ predictions?: Array<{ embeddings: { values: number[]; statistics?: { token_count?: number } } }> }>('embeddings', ctx, {
      body: { instances: inputs.map((content) => ({ content })), ...(req.dimensions ? { parameters: { outputDimensionality: req.dimensions } } : {}) },
    });
    const preds = body.predictions ?? [];
    const tokens = preds.reduce((n, p) => n + (p.embeddings.statistics?.token_count ?? 0), 0);
    return { status: res.status, headers: res.headers, latencyMs, response: { object: 'list' as const, model: ctx.model, data: preds.map((p, index) => ({ object: 'embedding' as const, index, embedding: p.embeddings.values })), usage: { prompt_tokens: tokens, total_tokens: tokens } } };
  }
}
