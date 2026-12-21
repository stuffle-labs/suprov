import type { Info, KeyValidation, LocalRuntime, MaskedKey, OfferedModel, ProviderView, RoutingPolicy, Usage, CapacityState } from './types';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ClientOptions {
  token: () => string | undefined;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Called on 401 so the app can drop the token and return to the connect screen. */
  onUnauthorized?: () => void;
  /** Called on 403 (signed in, but this identity may not use the dashboard). */
  onForbidden?: (message: string) => void;
}

/** Thin typed client for the gateway. Every call carries `Authorization: Bearer <token>`. */
export function createClient(opts: ClientOptions) {
  const base = (opts.baseUrl ?? '').replace(/\/$/, '');
  const f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  function headers(extra?: HeadersInit): Headers {
    const h = new Headers(extra);
    const t = opts.token();
    if (t) h.set('authorization', `Bearer ${t}`);
    return h;
  }

  async function raw(path: string, init: RequestInit = {}): Promise<Response> {
    const h = headers(init.headers);
    if (init.body && !h.has('content-type')) h.set('content-type', 'application/json');
    const res = await f(base + path, { ...init, headers: h, cache: 'no-store' });
    if (res.status === 401) opts.onUnauthorized?.();
    if (res.status === 403 && path.startsWith('/admin/')) {
      const msg = await res.clone().json().then((b: { error?: { message?: string } }) => b?.error?.message ?? 'not allowed', () => 'not allowed');
      opts.onForbidden?.(msg);
    }
    return res;
  }

  async function req<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await raw(path, init);
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    if (!res.ok) {
      const msg = (body as { error?: { message?: string } })?.error?.message ?? `${res.status} ${res.statusText}`;
      throw new ApiError(msg, res.status, body);
    }
    return body as T;
  }

  const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

  return {
    raw,
    headers,
    health: () => req<{ ok: boolean; edition: string; providers: number; keys: number }>('/healthz'),
    info: () => req<Info>('/admin/api/info'),
    providers: () => req<{ providers: ProviderView[] }>('/admin/api/providers').then((r) => r.providers),
    providerModels: (id: string) => req<{ provider: string; items: OfferedModel[] }>(`/admin/api/providers/${encodeURIComponent(id)}/models`).then((r) => r.items),
    patchProvider: (id: string, patch: { enabled?: boolean; priority?: number; modelGate?: import('./modelGate').ModelGate | null }) => req<ProviderView>(`/admin/api/providers/${encodeURIComponent(id)}`, json('PATCH', patch)),
    keys: () => req<{ keys: MaskedKey[] }>('/admin/api/keys').then((r) => r.keys),
    addKey: (input: { providerId: string; label?: string; secret?: string; fields?: Record<string, string>; baseUrl?: string }) =>
      req<{ key: MaskedKey; validation?: KeyValidation }>('/admin/api/keys', json('POST', input)),
    removeKey: (id: string) => req<{ deleted: boolean }>(`/admin/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    testKey: (id: string) => req<KeyValidation>(`/admin/api/keys/${encodeURIComponent(id)}/test`, { method: 'POST' }),
    capacity: () => req<{ at: number; capacity: CapacityState[] }>('/admin/api/capacity'),
    usage: (period: 'day' | 'week' | 'month' | 'all') => req<Usage>(`/admin/api/usage?period=${period}`),
    routing: () => req<RoutingPolicy>('/admin/api/routing'),
    putRouting: (patch: Partial<RoutingPolicy>) => req<RoutingPolicy>('/admin/api/routing', json('PUT', patch)),
    discover: () => req<{ localRuntimes: LocalRuntime[] }>('/admin/api/discover', { method: 'POST' }),
    models: () => req<{ data: Array<{ id: string; owned_by: string; description?: string }> }>('/v1/models').then((r) => r.data),
  };
}

export type Client = ReturnType<typeof createClient>;

export interface StreamResult {
  provider?: string;
  model?: string;
  attempts?: string;
}

/** Streams a chat completion over SSE, calling `onDelta` per content chunk. */
export async function streamChat(
  client: Client,
  body: { model: string; messages: Array<{ role: string; content: string }>; max_tokens?: number },
  onDelta: (text: string) => void,
  signal?: AbortSignal,
): Promise<StreamResult> {
  const res = await client.raw('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ ...body, stream: true }), signal });
  const meta: StreamResult = {
    provider: res.headers.get('x-suprov-provider') ?? undefined,
    model: res.headers.get('x-suprov-model') ?? undefined,
    attempts: res.headers.get('x-suprov-attempts') ?? undefined,
  };
  if (!res.ok || !res.body) {
    const text = await res.text();
    let msg = `${res.status} ${res.statusText}`;
    try {
      msg = JSON.parse(text).error?.message ?? msg;
    } catch {
      /* not json */
    }
    throw new ApiError(msg, res.status);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return meta;
      try {
        const chunk = JSON.parse(data);
        if (chunk.error) throw new ApiError(chunk.error.message ?? 'stream error', 502);
        const d = chunk.choices?.[0]?.delta;
        const text = d?.content ?? d?.reasoning_content ?? '';
        if (text) onDelta(text);
      } catch (e) {
        if (e instanceof ApiError) throw e;
      }
    }
  }
  return meta;
}
