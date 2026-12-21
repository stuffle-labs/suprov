import type { ChatChunk, ChatContentPart, ChatMessage, ChatRequest, EmbeddingsRequest } from '../../../types.js';
type ChunkBase = { id: string; object: 'chat.completion.chunk'; created: number; model: string };
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { genId, nowSec } from '../transport.js';
import { BedrockToolCodec, textOf, type ToolCallCodec } from '../tools.js';
import { UpstreamError, type ProtocolContext } from '../types.js';

type Block = Record<string, unknown>;

const IMAGE_FORMATS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };

function toBlocks(content: ChatMessage['content']): Block[] {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  const out: Block[] = [];
  for (const p of content as ChatContentPart[]) {
    if (p.type === 'text' && p.text) out.push({ text: p.text });
    else if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      const m = url ? /^data:([^;]+);base64,(.*)$/.exec(url) : null;
      if (m && IMAGE_FORMATS[m[1]]) out.push({ image: { format: IMAGE_FORMATS[m[1]], source: { bytes: m[2] } } });
    }
  }
  return out;
}

/** OpenAI chat → Bedrock Converse request body. */
export function toConverseRequest(req: ChatRequest, tools: ToolCallCodec = new BedrockToolCodec()): Record<string, unknown> {
  const system: Block[] = [];
  const messages: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: Block[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  const byRole: Record<string, (m: ChatMessage) => void> = {
    system: (m) => system.push({ text: textOf(m.content) }),
    developer: (m) => system.push({ text: textOf(m.content) }),
    user: (m) => push('user', toBlocks(m.content)),
    assistant: (m) => push('assistant', [...toBlocks(m.content), ...(tools.encodeCalls(m.tool_calls ?? []) as Block[])]),
    tool: (m) => push('user', [tools.encodeResult(m) as Block]),
  };
  for (const m of req.messages) byRole[m.role]?.(m);
  const inferenceConfig: Record<string, unknown> = {};
  const max = req.max_completion_tokens ?? req.max_tokens;
  if (max) inferenceConfig.maxTokens = max;
  if (req.temperature !== undefined) inferenceConfig.temperature = req.temperature;
  if (req.top_p !== undefined) inferenceConfig.topP = req.top_p;
  if (req.stop) inferenceConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  return { messages, ...(system.length ? { system } : {}), ...(Object.keys(inferenceConfig).length ? { inferenceConfig } : {}), ...tools.encodeTools(req.tools, req.tool_choice) };
}

const STOP: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls', content_filtered: 'content_filter', guardrail_intervened: 'content_filter' };
const usageOf = (u: any) => ({ prompt_tokens: u?.inputTokens ?? 0, completion_tokens: u?.outputTokens ?? 0, total_tokens: u?.totalTokens ?? (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) });

export class BedrockConverseCodec implements OperationCodec<'chat'> {
  readonly id = 'bedrock-converse';
  readonly op = 'chat' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat'>> {
    const { res, latencyMs, body: r } = await parts.transport.json<any>('chat', ctx, { body: parts.decorate(toConverseRequest(req, parts.tools), ctx) });
    const content: Block[] = r.output?.message?.content ?? [];
    const text = content.filter((b) => typeof b.text === 'string').map((b) => b.text).join('');
    const toolCalls = parts.tools.decodeCalls(content);
    return {
      status: res.status,
      headers: res.headers,
      latencyMs,
      completion: {
        id: genId(),
        object: 'chat.completion' as const,
        created: nowSec(),
        model: ctx.model,
        choices: [{ index: 0, message: { role: 'assistant' as const, content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: STOP[r.stopReason] ?? 'stop' }],
        usage: usageOf(r.usage),
      },
    };
  }
}

interface BState {
  base: ChunkBase;
  toolIndex: Map<number, number>;
  finish: string | null;
  usage?: ReturnType<typeof usageOf>;
}
const BEDROCK_EVENTS: Record<string, (d: any, s: BState) => ChatChunk[]> = {
  messageStart: (_d, s) => [{ ...s.base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }],
  contentBlockStart: (d, s) => {
    const tu = d.start?.toolUse;
    if (!tu) return [];
    const idx = s.toolIndex.size;
    s.toolIndex.set(d.contentBlockIndex, idx);
    return [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: tu.toolUseId, type: 'function', function: { name: tu.name, arguments: '' } }] }, finish_reason: null }] }];
  },
  contentBlockDelta: (d, s) => {
    if (typeof d.delta?.text === 'string') return [{ ...s.base, choices: [{ index: 0, delta: { content: d.delta.text }, finish_reason: null }] }];
    if (d.delta?.toolUse) return [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: s.toolIndex.get(d.contentBlockIndex) ?? 0, function: { arguments: d.delta.toolUse.input ?? '' } }] }, finish_reason: null }] }];
    return [];
  },
  messageStop: (d, s) => {
    s.finish = STOP[d.stopReason] ?? 'stop';
    return [];
  },
  metadata: (d, s) => {
    s.usage = usageOf(d.usage);
    return [];
  },
};

export class BedrockConverseStreamCodec implements OperationCodec<'chat-stream'> {
  readonly id = 'bedrock-converse-stream';
  readonly op = 'chat-stream' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat-stream'>> {
    const { res, latencyMs } = await parts.transport.send('chat-stream', ctx, { body: parts.decorate(toConverseRequest(req, parts.tools), ctx), accept: parts.stream.accept, stream: true });
    if (!res.body) throw new UpstreamError('no body', 'server', res.status, res.headers);
    const events = parts.stream.decode(res.body);
    const model = ctx.model;
    async function* gen(): AsyncGenerator<ChatChunk> {
      const s: BState = { base: { id: genId(), object: 'chat.completion.chunk', created: nowSec(), model }, toolIndex: new Map(), finish: null };
      for await (const ev of events) {
        const d = ev.data;
        if (!d || typeof d !== 'object') continue;
        yield* BEDROCK_EVENTS[ev.event ?? '']?.(d, s) ?? [];
      }
      yield { ...s.base, choices: [{ index: 0, delta: {}, finish_reason: s.finish ?? 'stop' }] };
      if (s.usage) yield { ...s.base, choices: [], usage: s.usage };
    }
    return { status: res.status, headers: res.headers, latencyMs, chunks: gen() };
  }
}

/** Titan / Cohere embeddings through `InvokeModel` (one input per call for Titan). */
export class BedrockEmbeddingsCodec implements OperationCodec<'embeddings'> {
  readonly id = 'bedrock-embeddings';
  readonly op = 'embeddings' as const;
  async run(req: EmbeddingsRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'embeddings'>> {
    const inputs = Array.isArray(req.input) ? (req.input as unknown[]).map(String) : [String(req.input)];
    const data: Array<{ object: 'embedding'; index: number; embedding: number[] }> = [];
    let tokens = 0;
    let last: { res: Response; latencyMs: number } | undefined;
    for (const [index, inputText] of inputs.entries()) {
      const r = await parts.transport.json<{ embedding: number[]; inputTextTokenCount?: number }>('invoke', ctx, { body: { inputText, ...(req.dimensions ? { dimensions: req.dimensions } : {}) } });
      data.push({ object: 'embedding', index, embedding: r.body.embedding });
      tokens += r.body.inputTextTokenCount ?? 0;
      last = r;
    }
    return { status: last!.res.status, headers: last!.res.headers, latencyMs: last!.latencyMs, response: { object: 'list' as const, model: ctx.model, data, usage: { prompt_tokens: tokens, total_tokens: tokens } } };
  }
}

