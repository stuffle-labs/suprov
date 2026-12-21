import { afterEach, describe, expect, it } from 'vitest';
import { ProtocolFactory, fromAnthropicResponse, toAnthropicRequest, toCohereRequest, UpstreamError, type ChatChunk } from '../src/index.js';
import { fakeUpstream, json, okBehavior, spec, sse } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const reg = new ProtocolFactory();
const key = (fields: Record<string, string> = {}) => ({ id: 'k', providerId: 'x', label: 'k', secret: 'secret-value-123', fields });
async function collect(it: AsyncIterable<ChatChunk>) {
  const out: ChatChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe('anthropic protocol', () => {
  it('translates system, tools, tool results and images', () => {
    const body = toAnthropicRequest(
      {
        model: 'x',
        max_tokens: 100,
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
          { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
          { role: 'tool', tool_call_id: 't1', content: 'result' },
        ],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
        tool_choice: 'required',
      },
      'claude-x',
    );
    expect(body.system).toBe('be brief');
    expect(body.tool_choice).toEqual({ type: 'any' });
    expect(body.tools).toEqual([{ name: 'f', description: undefined, input_schema: { type: 'object' } }]);
    const msgs = body.messages as any[];
    expect(msgs[0].content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } });
    expect(msgs[1].content[0]).toEqual({ type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } });
    expect(msgs[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] });
  });

  it('maps responses including tool calls and usage', () => {
    const c = fromAnthropicResponse({ id: 'm1', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't', name: 'f', input: { q: 1 } }], stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 3 } }, 'claude');
    expect(c.choices[0].finish_reason).toBe('tool_calls');
    expect(c.choices[0].message.tool_calls![0].function).toEqual({ name: 'f', arguments: '{"q":1}' });
    expect(c.usage).toEqual({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
  });

  it('streams Messages SSE as OpenAI chunks with x-api-key auth', async () => {
    const up = await fakeUpstream((call, res) =>
      sse(res, [
        { type: 'message_start', message: { usage: { input_tokens: 9 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu', name: 'f' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a"' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ]),
    );
    cleanups.push(up.close);
    const p = spec({ id: 'anthropic', apiStyle: 'anthropic', baseUrl: `${up.url}/v1`, auth: { type: 'header', header: 'x-api-key' } });
    const r = await reg.for(p).chatStream({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key(), model: 'claude' });
    const chunks = await collect(r.chunks);
    expect(up.calls[0].headers['x-api-key']).toBe('secret-value-123');
    expect(up.calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(up.calls[0].path).toBe('/v1/messages');
    expect(chunks.map((c) => c.choices[0]?.delta?.content).filter(Boolean).join('')).toBe('Hi');
    expect(chunks.find((c) => c.choices[0]?.delta?.tool_calls)?.choices[0].delta.tool_calls![0]).toMatchObject({ index: 0, id: 'tu', function: { name: 'f' } });
    expect(chunks.at(-2)!.choices[0].finish_reason).toBe('tool_calls');
    expect(chunks.at(-1)!.usage).toEqual({ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 });
  });
});

describe('cohere protocol', () => {
  it('translates to v2 chat and back', async () => {
    expect(toCohereRequest({ model: 'x', messages: [{ role: 'developer', content: 's' }, { role: 'user', content: 'u' }], top_p: 0.5, stop: 'END' }, 'command')).toMatchObject({
      model: 'command',
      messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
      p: 0.5,
      stop_sequences: ['END'],
    });
    const up = await fakeUpstream((call, res) => json(res, 200, { id: 'c', finish_reason: 'COMPLETE', message: { content: [{ type: 'text', text: 'yo' }] }, usage: { billed_units: { input_tokens: 2, output_tokens: 1 } } }));
    cleanups.push(up.close);
    const p = spec({ id: 'cohere', apiStyle: 'cohere', baseUrl: `${up.url}/v2` });
    const r = await reg.for(p).chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key(), model: 'command' });
    expect(up.calls[0].path).toBe('/v2/chat');
    expect(r.completion.choices[0].message.content).toBe('yo');
    expect(r.completion.usage!.total_tokens).toBe(3);
  });
});

describe('openai-compatible protocol family', () => {
  it('azure: api-key header; v1 URLs by default, deployment URLs with apiVersion', async () => {
    const up = await fakeUpstream(okBehavior());
    cleanups.push(up.close);
    const p = spec({ id: 'azure-openai', apiStyle: 'azure-openai', baseUrl: `${up.url}/{resource}/openai/v1`, auth: { type: 'header', header: 'api-key', extraFields: [{ name: 'resource', required: true }, { name: 'apiVersion', required: false }] } });
    const a = reg.for(p);
    await a.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key({ resource: 'myres' }), model: 'gpt-dep' });
    expect(up.calls[0].path).toBe('/myres/openai/v1/chat/completions');
    expect(up.calls[0].headers['api-key']).toBe('secret-value-123');
    expect(up.calls[0].headers.authorization).toBeUndefined();
    await a.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key({ resource: 'myres', apiVersion: '2024-10-21' }), model: 'gpt-dep' });
    expect(up.calls[1].path).toBe('/myres/openai/deployments/gpt-dep/chat/completions');
  });

  it('maps 429 to rate_limit with Gemini quota hints; native styles are a clear stub', async () => {
    const up = await fakeUpstream((call, res) => json(res, 429, [{ error: { message: 'q', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] } }]));
    cleanups.push(up.close);
    const p = spec({ id: 'google-ai-studio', apiStyle: 'gemini', baseUrl: `${up.url}/v1beta/openai` });
    const err: any = await reg.for(p).chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key(), model: 'gemini' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.kind).toBe('rate_limit');
    expect(err.quotaHint).toMatchObject({ retryAfterMs: 12_000, window: 'minute' });

    const native = spec({ id: 'some-native', apiStyle: 'native' });
    expect(reg.for(native).supported).toBe(false);
    await expect(reg.for(native).chat({ model: 'x', messages: [] }, { provider: native, key: key(), model: 'm' })).rejects.toThrow(/not yet supported/);
  });

  it('declarative YAML quirks drop unsupported fields (no provider ids in code)', async () => {
    const up = await fakeUpstream(okBehavior());
    cleanups.push(up.close);
    const p = spec({ id: 'any-provider', baseUrl: `${up.url}/v1`, quirks: { dropFields: ['user', 'stream_options'], streamUsage: false } });
    await reg.for(p).chatStream({ model: 'x', user: 'u', messages: [{ role: 'user', content: 'hi' }] }, { provider: p, key: key(), model: 'mistral-small' }).then((r: any) => collect(r.chunks));
    expect(up.calls[0].body.user).toBeUndefined();
    expect(up.calls[0].body.stream_options).toBeUndefined();
  });

  it('missing required key is an auth error before any network call', async () => {
    const p = spec({ id: 'needs-key' });
    await expect(reg.for(p).chat({ model: 'x', messages: [] }, { provider: p, key: { ...key(), secret: undefined }, model: 'm' })).rejects.toMatchObject({ kind: 'auth' });
  });
});
