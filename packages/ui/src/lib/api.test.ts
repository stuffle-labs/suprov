import { describe, expect, it, vi } from 'vitest';
import { ApiError, createClient, streamChat } from './api';

function fakeFetch(body: unknown = {}, status = 200, headers: Record<string, string> = {}) {
  return vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }));
}

describe('api client', () => {
  it('sends the bearer token on admin calls', async () => {
    const f = fakeFetch({ providers: [] });
    const c = createClient({ token: () => 'spv_test_token', fetch: f });
    await c.providers();
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('/admin/api/providers');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer spv_test_token');
  });

  it('reads the token lazily on each request and sets JSON content type for bodies', async () => {
    let tok = 'first_token_1';
    const f = fakeFetch({ deleted: true });
    const c = createClient({ token: () => tok, fetch: f });
    await c.patchProvider('groq', { enabled: false });
    tok = 'second_token_2';
    await c.removeKey('k/1');
    const h1 = new Headers(f.mock.calls[0][1]?.headers);
    const h2 = new Headers(f.mock.calls[1][1]?.headers);
    expect(h1.get('authorization')).toBe('Bearer first_token_1');
    expect(h1.get('content-type')).toBe('application/json');
    expect(f.mock.calls[0][1]?.body).toBe(JSON.stringify({ enabled: false }));
    expect(h2.get('authorization')).toBe('Bearer second_token_2');
    expect(f.mock.calls[1][0]).toBe('/admin/api/keys/k%2F1');
  });

  it('omits the header with no token, surfaces API errors and signals 401', async () => {
    const onUnauthorized = vi.fn();
    const f = fakeFetch({ error: { message: 'unauthorized' } }, 401);
    const c = createClient({ token: () => undefined, fetch: f, onUnauthorized });
    await expect(c.info()).rejects.toMatchObject({ name: 'ApiError', status: 401, message: 'unauthorized' });
    expect(new Headers(f.mock.calls[0][1]?.headers).has('authorization')).toBe(false);
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('streams chat deltas with auth and routing metadata', async () => {
    const sse = ['data: {"choices":[{"delta":{"content":"Hel"}}]}', '', 'data: {"choices":[{"delta":{"content":"lo"}}]}', '', 'data: [DONE]', ''].join('\n');
    const f = fakeFetch(sse, 200, { 'content-type': 'text/event-stream', 'x-suprov-model': 'groq/m', 'x-suprov-attempts': '1' });
    const c = createClient({ token: () => 'tok_abcdefgh', fetch: f });
    let text = '';
    const meta = await streamChat(c, { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }, (d) => (text += d));
    expect(text).toBe('Hello');
    expect(meta).toMatchObject({ model: 'groq/m', attempts: '1' });
    expect(new Headers(f.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer tok_abcdefgh');
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toMatchObject({ model: 'auto', stream: true });
    await expect(streamChat(createClient({ token: () => 't', fetch: fakeFetch({ error: { message: 'no capacity' } }, 503) }), { model: 'auto', messages: [] }, () => {})).rejects.toBeInstanceOf(ApiError);
  });
});
