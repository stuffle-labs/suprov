import type { ChatMessage, ToolCall, ToolDef } from '../../types.js';

type Obj = Record<string, unknown>;

function parseArgs(args: string | undefined): unknown {
  try {
    return JSON.parse(args || '{}');
  } catch {
    return { _raw: args };
  }
}

export function textOf(content: ChatMessage['content']): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content.map((p) => (p.type === 'text' ? (p.text ?? '') : '')).join('');
}

/**
 * Translates OpenAI tool definitions, tool choice, assistant tool calls and tool results to and from one
 * upstream wire format. Parallel calls are preserved as ordered lists in both directions.
 */
export interface ToolCallCodec {
  readonly id: string;
  /** Tool definitions + tool choice → fields merged into the upstream request body. */
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj;
  /** Assistant `tool_calls` → upstream content blocks / call objects. */
  encodeCalls(calls: ToolCall[]): unknown[];
  /** A `role: tool` message → one upstream tool-result block / message. */
  encodeResult(msg: ChatMessage): unknown;
  /** Upstream call blocks → OpenAI tool calls. */
  decodeCalls(blocks: unknown[]): ToolCall[];
  /** Upstream tool-result block → OpenAI tool message (for round-trips and history translation). */
  decodeResult(block: unknown): ChatMessage;
}

const choiceName = (c: unknown) => (c && typeof c === 'object' ? (c as { function?: { name?: string } }).function?.name : undefined);

export class OpenAIToolCodec implements ToolCallCodec {
  readonly id = 'openai';
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj {
    return { ...(tools?.length ? { tools } : {}), ...(choice !== undefined ? { tool_choice: choice } : {}) };
  }
  encodeCalls(calls: ToolCall[]): unknown[] {
    return calls;
  }
  encodeResult(msg: ChatMessage): unknown {
    return { role: 'tool', tool_call_id: msg.tool_call_id, content: textOf(msg.content) };
  }
  decodeCalls(blocks: unknown[]): ToolCall[] {
    return blocks as ToolCall[];
  }
  decodeResult(block: unknown): ChatMessage {
    const b = block as Obj;
    return { role: 'tool', tool_call_id: String(b.tool_call_id), content: String(b.content ?? '') };
  }
}

export class AnthropicToolCodec implements ToolCallCodec {
  readonly id = 'anthropic';
  private static readonly CHOICE: Record<string, Obj | undefined> = { required: { type: 'any' }, auto: { type: 'auto' }, none: undefined };
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj {
    if (!tools?.length || choice === 'none') return {};
    const out: Obj = { tools: tools.map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters ?? { type: 'object', properties: {} } })) };
    const named = choiceName(choice);
    const mapped = named ? { type: 'tool', name: named } : typeof choice === 'string' ? AnthropicToolCodec.CHOICE[choice] : undefined;
    if (mapped) out.tool_choice = mapped;
    return out;
  }
  encodeCalls(calls: ToolCall[]): unknown[] {
    return calls.map((tc) => ({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) }));
  }
  encodeResult(msg: ChatMessage): unknown {
    return { type: 'tool_result', tool_use_id: msg.tool_call_id, content: textOf(msg.content) };
  }
  decodeCalls(blocks: unknown[]): ToolCall[] {
    return (blocks as Obj[]).filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), type: 'function', function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
  }
  decodeResult(block: unknown): ChatMessage {
    const b = block as Obj;
    return { role: 'tool', tool_call_id: String(b.tool_use_id), content: typeof b.content === 'string' ? b.content : JSON.stringify(b.content) };
  }
}

/** Gemini `functionDeclarations` / `functionCall` / `functionResponse`. Gemini has no call ids; names are used. */
export class GeminiToolCodec implements ToolCallCodec {
  readonly id = 'gemini';
  private static readonly MODE: Record<string, string> = { auto: 'AUTO', required: 'ANY', none: 'NONE' };
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj {
    if (!tools?.length) return {};
    const named = choiceName(choice);
    const mode = named ? 'ANY' : typeof choice === 'string' ? GeminiToolCodec.MODE[choice] : undefined;
    return {
      tools: [{ functionDeclarations: tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })) }],
      ...(mode ? { toolConfig: { functionCallingConfig: { mode, ...(named ? { allowedFunctionNames: [named] } : {}) } } } : {}),
    };
  }
  encodeCalls(calls: ToolCall[]): unknown[] {
    return calls.map((tc) => ({ functionCall: { name: tc.function.name, args: parseArgs(tc.function.arguments) } }));
  }
  encodeResult(msg: ChatMessage): unknown {
    const name = String(msg.name ?? msg.tool_call_id ?? '');
    const text = textOf(msg.content);
    const parsed = parseArgs(text);
    return { functionResponse: { name, response: parsed && typeof parsed === 'object' && !('_raw' in (parsed as Obj)) ? parsed : { content: text } } };
  }
  decodeCalls(blocks: unknown[]): ToolCall[] {
    return (blocks as Obj[])
      .filter((b) => b.functionCall)
      .map((b, i) => {
        const fc = b.functionCall as { name: string; args?: unknown; id?: string };
        return { id: fc.id ?? `call_${i}_${fc.name}`, type: 'function', function: { name: fc.name, arguments: JSON.stringify(fc.args ?? {}) } };
      });
  }
  decodeResult(block: unknown): ChatMessage {
    const fr = (block as { functionResponse: { name: string; response: unknown } }).functionResponse;
    return { role: 'tool', tool_call_id: fr.name, name: fr.name, content: JSON.stringify(fr.response) };
  }
}

/** Cohere v2 uses OpenAI-shaped tool_calls with upper-case tool choice. */
export class CohereToolCodec implements ToolCallCodec {
  readonly id = 'cohere';
  private static readonly CHOICE: Record<string, string> = { required: 'REQUIRED', none: 'NONE' };
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj {
    const mapped = typeof choice === 'string' ? CohereToolCodec.CHOICE[choice] : undefined;
    return { ...(tools?.length ? { tools } : {}), ...(mapped ? { tool_choice: mapped } : {}) };
  }
  encodeCalls(calls: ToolCall[]): unknown[] {
    return calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: c.function.arguments } }));
  }
  encodeResult(msg: ChatMessage): unknown {
    return { role: 'tool', tool_call_id: msg.tool_call_id, content: textOf(msg.content) };
  }
  decodeCalls(blocks: unknown[]): ToolCall[] {
    return (blocks as Obj[]).map((t) => {
      const f = (t.function ?? {}) as { name?: string; arguments?: string };
      return { id: String(t.id), type: 'function', function: { name: String(f.name), arguments: f.arguments ?? '{}' } };
    });
  }
  decodeResult(block: unknown): ChatMessage {
    const b = block as Obj;
    return { role: 'tool', tool_call_id: String(b.tool_call_id), content: typeof b.content === 'string' ? b.content : JSON.stringify(b.content) };
  }
}

/** Bedrock Converse `toolConfig` / `toolUse` / `toolResult` content blocks. */
export class BedrockToolCodec implements ToolCallCodec {
  readonly id = 'bedrock';
  encodeTools(tools: ToolDef[] | undefined, choice: unknown): Obj {
    if (!tools?.length || choice === 'none') return {};
    const named = choiceName(choice);
    const toolChoice = named ? { tool: { name: named } } : choice === 'required' ? { any: {} } : choice === 'auto' ? { auto: {} } : undefined;
    return {
      toolConfig: {
        tools: tools.map((t) => ({ toolSpec: { name: t.function.name, description: t.function.description, inputSchema: { json: t.function.parameters ?? { type: 'object', properties: {} } } } })),
        ...(toolChoice ? { toolChoice } : {}),
      },
    };
  }
  encodeCalls(calls: ToolCall[]): unknown[] {
    return calls.map((tc) => ({ toolUse: { toolUseId: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) } }));
  }
  encodeResult(msg: ChatMessage): unknown {
    return { toolResult: { toolUseId: msg.tool_call_id, content: [{ text: textOf(msg.content) }] } };
  }
  decodeCalls(blocks: unknown[]): ToolCall[] {
    return (blocks as Obj[])
      .filter((b) => b.toolUse)
      .map((b) => {
        const t = b.toolUse as { toolUseId: string; name: string; input?: unknown };
        return { id: t.toolUseId, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) } };
      });
  }
  decodeResult(block: unknown): ChatMessage {
    const r = (block as { toolResult: { toolUseId: string; content: Array<{ text?: string; json?: unknown }> } }).toolResult;
    return { role: 'tool', tool_call_id: r.toolUseId, content: r.content.map((c) => c.text ?? JSON.stringify(c.json)).join('') };
  }
}

export class ToolCodecRegistry {
  private readonly byId = new Map<string, ToolCallCodec>();
  constructor() {
    for (const c of [new OpenAIToolCodec(), new AnthropicToolCodec(), new GeminiToolCodec(), new CohereToolCodec(), new BedrockToolCodec()]) this.register(c);
  }
  register(c: ToolCallCodec): void {
    this.byId.set(c.id, c);
  }
  get(id: string): ToolCallCodec | undefined {
    return this.byId.get(id);
  }
}
