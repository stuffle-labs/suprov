import type { ChatChunk, ChatCompletion, ChatMessage, ChatRequest, EmbeddingsRequest } from '../../../types.js';
type ChunkBase = { id: string; object: 'chat.completion.chunk'; created: number; model: string };
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { genId, nowSec } from '../transport.js';
import { CohereToolCodec, textOf, type ToolCallCodec } from '../tools.js';
import { UpstreamError, type ProtocolContext } from '../types.js';

const byRole: Record<string, (m: ChatMessage, t: ToolCallCodec) => Record<string, unknown>> = {
  tool: (m, t) => t.encodeResult(m) as Record<string, unknown>,
  assistant: (m, t) => ({ role: 'assistant', ...(m.content ? { content: textOf(m.content) } : {}), ...(m.tool_calls?.length ? { tool_calls: t.encodeCalls(m.tool_calls) } : {}) }),
  developer: (m) => ({ role: 'system', content: textOf(m.content) }),
};
const defaultRole = (m: ChatMessage) => ({ role: m.role, content: textOf(m.content) });

/** OpenAI chat request → Cohere v2 /chat body. */
export function toCohereRequest(req: ChatRequest, model: string, tools: ToolCallCodec = new CohereToolCodec()): Record<string, unknown> {
  const messages = req.messages.map((m) => (byRole[m.role] ?? defaultRole)(m, tools));
  const body: Record<string, unknown> = { model, messages, ...tools.encodeTools(req.tools, req.tool_choice) };
  const max = req.max_completion_tokens ?? req.max_tokens;
  if (max) body.max_tokens = max;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.top_p !== undefined) body.p = req.top_p;
  if (req.stop) body.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  return body;
}

const FINISH: Record<string, string> = { COMPLETE: 'stop', STOP_SEQUENCE: 'stop', MAX_TOKENS: 'length', TOOL_CALL: 'tool_calls', ERROR: 'stop' };

function usageOf(u: any) {
  const p = u?.billed_units?.input_tokens ?? u?.tokens?.input_tokens ?? 0;
  const c = u?.billed_units?.output_tokens ?? u?.tokens?.output_tokens ?? 0;
  return { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
}

export class CohereChatCodec implements OperationCodec<'chat'> {
  readonly id = 'cohere-chat';
  readonly op = 'chat' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat'>> {
    const { res, latencyMs, body: r } = await parts.transport.json<any>('chat', ctx, { body: parts.decorate(toCohereRequest(req, ctx.model, parts.tools), ctx) });
    const text = (r.message?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    const toolCalls = parts.tools.decodeCalls(r.message?.tool_calls ?? []);
    const completion: ChatCompletion = {
      id: r.id ?? genId(),
      object: 'chat.completion',
      created: nowSec(),
      model: ctx.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: FINISH[r.finish_reason] ?? 'stop' }],
      usage: usageOf(r.usage),
    };
    return { status: res.status, headers: res.headers, latencyMs, completion };
  }
}

interface CState {
  base: ChunkBase;
  toolIdx: number;
}
const COHERE_EVENTS: Record<string, (d: any, s: CState) => ChatChunk[] | null> = {
  'message-start': (_d, s) => [{ ...s.base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }],
  'content-delta': (d, s) => [{ ...s.base, choices: [{ index: 0, delta: { content: d.delta?.message?.content?.text ?? '' }, finish_reason: null }] }],
  'tool-call-start': (d, s) => {
    s.toolIdx++;
    const t = d.delta?.message?.tool_calls ?? {};
    return [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: s.toolIdx, id: t.id, type: 'function', function: { name: t.function?.name, arguments: t.function?.arguments ?? '' } }] }, finish_reason: null }] }];
  },
  'tool-call-delta': (d, s) => [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: s.toolIdx, function: { arguments: d.delta?.message?.tool_calls?.function?.arguments ?? '' } }] }, finish_reason: null }] }],
  'message-end': (d, s) => [
    { ...s.base, choices: [{ index: 0, delta: {}, finish_reason: FINISH[d.delta?.finish_reason] ?? 'stop' }] },
    { ...s.base, choices: [], usage: usageOf(d.delta?.usage) },
  ],
};

export class CohereChatStreamCodec implements OperationCodec<'chat-stream'> {
  readonly id = 'cohere-chat-stream';
  readonly op = 'chat-stream' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat-stream'>> {
    const { res, latencyMs } = await parts.transport.send('chat', ctx, { body: parts.decorate({ ...toCohereRequest(req, ctx.model, parts.tools), stream: true }, ctx), accept: parts.stream.accept, stream: true });
    if (!res.body) throw new UpstreamError('no body', 'server', res.status, res.headers);
    const events = parts.stream.decode(res.body);
    const model = ctx.model;
    async function* gen(): AsyncGenerator<ChatChunk> {
      const s: CState = { base: { id: genId(), object: 'chat.completion.chunk', created: nowSec(), model }, toolIdx: -1 };
      for await (const ev of events) {
        const d = ev.data as any;
        if (!d || typeof d !== 'object') continue;
        const out = COHERE_EVENTS[d.type]?.(d, s) ?? [];
        yield* out;
        if (d.type === 'message-end') return;
      }
    }
    return { status: res.status, headers: res.headers, latencyMs, chunks: gen() };
  }
}

export class CohereEmbeddingsCodec implements OperationCodec<'embeddings'> {
  readonly id = 'cohere-embeddings';
  readonly op = 'embeddings' as const;
  async run(req: EmbeddingsRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'embeddings'>> {
    const texts = Array.isArray(req.input) ? (req.input as unknown[]).map(String) : [String(req.input)];
    const { res, latencyMs, body: r } = await parts.transport.json<any>('embeddings', ctx, { body: { model: ctx.model, texts, input_type: 'search_document', embedding_types: ['float'] } });
    const vecs: number[][] = r.embeddings?.float ?? r.embeddings ?? [];
    const u = usageOf(r.meta);
    return {
      status: res.status,
      headers: res.headers,
      latencyMs,
      response: { object: 'list' as const, model: ctx.model, data: vecs.map((embedding, index) => ({ object: 'embedding' as const, index, embedding })), usage: { prompt_tokens: u.prompt_tokens, total_tokens: u.prompt_tokens } },
    };
  }
}
