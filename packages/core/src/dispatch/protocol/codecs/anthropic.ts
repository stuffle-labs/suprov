import type { ChatChunk, ChatCompletion, ChatContentPart, ChatMessage, ChatRequest, ToolCall, Usage } from '../../../types.js';
type ChunkBase = { id: string; object: 'chat.completion.chunk'; created: number; model: string };
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { genId, nowSec } from '../transport.js';
import { textOf, type ToolCallCodec } from '../tools.js';
import { AnthropicToolCodec } from '../tools.js';
import { UpstreamError, type ProtocolContext } from '../types.js';

type ABlock = Record<string, unknown>;
interface AMessage {
  role: 'user' | 'assistant';
  content: ABlock[];
}

function partsToBlocks(content: ChatMessage['content']): ABlock[] {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  const out: ABlock[] = [];
  for (const p of content as ChatContentPart[]) {
    if (p.type === 'text' && p.text) out.push({ type: 'text', text: p.text });
    else if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (!url) continue;
      const m = /^data:([^;]+);base64,(.*)$/.exec(url);
      out.push(m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : { type: 'image', source: { type: 'url', url } });
    }
  }
  return out;
}

/** OpenAI chat request → Anthropic Messages request body. */
export function toAnthropicRequest(req: ChatRequest, model: string, tools: ToolCallCodec = new AnthropicToolCodec()): Record<string, unknown> {
  const system: string[] = [];
  const messages: AMessage[] = [];
  const push = (role: AMessage['role'], blocks: ABlock[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  const byRole: Record<string, (m: ChatMessage) => void> = {
    system: (m) => system.push(textOf(m.content)),
    developer: (m) => system.push(textOf(m.content)),
    user: (m) => push('user', partsToBlocks(m.content)),
    assistant: (m) => push('assistant', [...partsToBlocks(m.content), ...(tools.encodeCalls(m.tool_calls ?? []) as ABlock[])]),
    tool: (m) => push('user', [tools.encodeResult(m) as ABlock]),
  };
  for (const m of req.messages) byRole[m.role]?.(m);
  const body: Record<string, unknown> = { model, messages, max_tokens: req.max_completion_tokens ?? req.max_tokens ?? 4096 };
  if (system.length) body.system = system.join('\n\n');
  if (req.temperature !== undefined) body.temperature = Math.min(1, req.temperature);
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.stop) body.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  Object.assign(body, tools.encodeTools(req.tools, req.tool_choice));
  if (req.user) body.metadata = { user_id: req.user };
  return body;
}

const STOP_MAP: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls' };

export function fromAnthropicResponse(r: Record<string, unknown>, model: string, tools: ToolCallCodec = new AnthropicToolCodec()): ChatCompletion {
  const content = (r.content as ABlock[]) ?? [];
  const text = content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('');
  const toolCalls: ToolCall[] = tools.decodeCalls(content);
  const u = (r.usage as Record<string, number>) ?? {};
  const prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return {
    id: String(r.id ?? genId()),
    object: 'chat.completion',
    created: nowSec(),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || (toolCalls.length ? null : ''), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: STOP_MAP[String(r.stop_reason)] ?? 'stop' }],
    usage: { prompt_tokens: prompt, completion_tokens: u.output_tokens ?? 0, total_tokens: prompt + (u.output_tokens ?? 0) },
  };
}

const VERSION_HEADER = { 'anthropic-version': '2023-06-01' };

export class AnthropicChatCodec implements OperationCodec<'chat'> {
  readonly id = 'anthropic-chat';
  readonly op = 'chat' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat'>> {
    const { res, latencyMs, body } = await parts.transport.json<Record<string, unknown>>('chat', ctx, { body: parts.decorate(toAnthropicRequest(req, ctx.model, parts.tools), ctx), headers: VERSION_HEADER });
    return { status: res.status, headers: res.headers, latencyMs, completion: fromAnthropicResponse(body, ctx.model, parts.tools) };
  }
}

type AEvent = Record<string, any>;
interface AState {
  base: ChunkBase;
  usage: Usage;
  toolIndex: Map<number, number>;
  finish: string | null;
}

/** Anthropic stream event type → chunks to emit (a table, not a switch). `null` ends the stream. */
const ANTHROPIC_EVENTS: Record<string, (d: AEvent, s: AState) => ChatChunk[] | null> = {
  message_start: (d, s) => {
    const u = d.message?.usage ?? {};
    s.usage.prompt_tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return [{ ...s.base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }];
  },
  content_block_start: (d, s) => {
    if (d.content_block?.type !== 'tool_use') return [];
    const idx = s.toolIndex.size;
    s.toolIndex.set(d.index, idx);
    return [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: d.content_block.id, type: 'function', function: { name: d.content_block.name, arguments: '' } }] }, finish_reason: null }] }];
  },
  content_block_delta: (d, s) => {
    if (d.delta?.type === 'text_delta') return [{ ...s.base, choices: [{ index: 0, delta: { content: d.delta.text }, finish_reason: null }] }];
    if (d.delta?.type === 'input_json_delta') return [{ ...s.base, choices: [{ index: 0, delta: { tool_calls: [{ index: s.toolIndex.get(d.index) ?? 0, function: { arguments: d.delta.partial_json } }] }, finish_reason: null }] }];
    return [];
  },
  message_delta: (d, s) => {
    if (d.usage?.output_tokens !== undefined) s.usage.completion_tokens = d.usage.output_tokens;
    if (d.delta?.stop_reason) s.finish = STOP_MAP[d.delta.stop_reason] ?? 'stop';
    return [];
  },
  error: (d) => {
    throw new UpstreamError(`anthropic stream error: ${d.error?.message ?? 'unknown'}`, 'server');
  },
  message_stop: () => null,
};

export class AnthropicChatStreamCodec implements OperationCodec<'chat-stream'> {
  readonly id = 'anthropic-chat-stream';
  readonly op = 'chat-stream' as const;
  async run(req: ChatRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'chat-stream'>> {
    const { res, latencyMs } = await parts.transport.send('chat', ctx, { body: parts.decorate({ ...toAnthropicRequest(req, ctx.model, parts.tools), stream: true }, ctx), headers: VERSION_HEADER, accept: parts.stream.accept, stream: true });
    if (!res.body) throw new UpstreamError('no body', 'server', res.status, res.headers);
    const events = parts.stream.decode(res.body);
    const model = ctx.model;
    async function* gen(): AsyncGenerator<ChatChunk> {
      const s: AState = { base: { id: genId(), object: 'chat.completion.chunk', created: nowSec(), model }, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, toolIndex: new Map(), finish: null };
      for await (const ev of events) {
        const d = ev.data as AEvent;
        if (!d || typeof d !== 'object') continue;
        const out = ANTHROPIC_EVENTS[d.type]?.(d, s) ?? (d.type in ANTHROPIC_EVENTS ? null : []);
        if (out === null) break;
        yield* out;
      }
      s.usage.total_tokens = s.usage.prompt_tokens + s.usage.completion_tokens;
      yield { ...s.base, choices: [{ index: 0, delta: {}, finish_reason: s.finish ?? 'stop' }] };
      yield { ...s.base, choices: [], usage: s.usage };
    }
    return { status: res.status, headers: res.headers, latencyMs, chunks: gen() };
  }
}

export const ANTHROPIC_VERSION_HEADER = VERSION_HEADER;
