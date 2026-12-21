import type { ProviderSpec } from '../../catalogue/schema.js';
import { extractMessage } from './errors.js';
import type { TemplateEndpointResolver } from './endpoints.js';
import { catalogueModel, type ModelGates } from './model-gate.js';
import {
  UpstreamError,
  type AuthStrategy,
  type ErrorClassifier,
  type HttpRequest,
  type ProtocolContext,
  type QuotaHint,
  type QuotaSignalReader,
} from './types.js';

export interface SendOptions {
  method?: string;
  /** JSON-serialised unless it is a string, bytes or FormData. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Extra URL template variables. */
  vars?: Record<string, string>;
  accept?: string;
  timeoutMs?: number;
  /** Absolute URL; bypasses endpoint resolution (job polling, upstream-provided result URLs). */
  absoluteUrl?: string;
  /** Skip auth (e.g. fetching a pre-signed result URL). */
  anonymous?: boolean;
  /**
   * Streaming response: `timeoutMs` covers only the wait for response headers, and the body fails with a
   * timeout when no chunk arrives for `ctx.streamIdleTimeoutMs` (default 60 s). A long but live stream is
   * never cut off; a stalled one is.
   */
  stream?: boolean;
}

export const DEFAULT_STREAM_IDLE_MS = 60_000;
/** Longest wait for the first byte of an answer (headers of a buffered call, first chunk of a stream). */
export const DEFAULT_FIRST_BYTE_MS = 25_000;

/** Re-emits `body`, failing it (and aborting the request) when no chunk arrives for `idleMs`. */
function withIdleTimeout(body: ReadableStream<Uint8Array>, idleMs: number, abort: (reason: Error) => void, firstByteMs = idleMs): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: NodeJS.Timeout | undefined;
  let started = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const wait = started ? idleMs : Math.min(firstByteMs, idleMs);
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new UpstreamError(started ? `timeout: no stream data for ${Math.round(wait / 1000)}s` : `timeout: no first byte within ${Math.round(wait / 1000)}s (stalled)`, 'timeout');
          abort(err);
          reject(err);
        }, idleMs);
      });
      try {
        const r = await Promise.race([reader.read(), idle]);
        if (r.done) controller.close();
        else {
          if (r.value.byteLength) started = true;
          controller.enqueue(r.value);
        }
      } catch (err) {
        reader.cancel(err).catch(() => {});
        controller.error(err);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      clearTimeout(timer);
      return reader.cancel(reason);
    },
  });
}

export interface SendResult {
  res: Response;
  latencyMs: number;
}

const isRaw = (b: unknown): b is string | Uint8Array | FormData => typeof b === 'string' || b instanceof Uint8Array || b instanceof FormData;

/**
 * The one HTTP path every protocol uses: resolves the endpoint, attaches credentials via the AuthStrategy,
 * applies static headers, enforces a timeout, and maps failures through the ErrorClassifier and
 * QuotaSignalReaders into a uniform UpstreamError.
 */
export class Transport {
  constructor(
    readonly endpoints: TemplateEndpointResolver,
    private readonly auth: AuthStrategy,
    private readonly authOptions: Record<string, string | number | boolean>,
    private readonly classifier: ErrorClassifier,
    private readonly quota: QuotaSignalReader[],
    private readonly staticHeaders: Record<string, string>,
    /** Per-provider model gate, checked before every upstream request (see model-gate.ts). */
    private readonly gates?: ModelGates,
    /** `quirks.modelTemplate`, to map the upstream model id back to the catalogue id the gate lists. */
    private readonly modelTemplate?: string,
  ) {}

  url(endpoint: string, ctx: ProtocolContext, vars?: Record<string, string>): string {
    return this.endpoints.url(endpoint, ctx, vars);
  }

  /** Whether the model gate lets this catalogue model of the provider through. */
  allows(providerId: string, model: string): boolean {
    return this.gates?.allows(providerId, model) ?? true;
  }

  hasEndpoint(endpoint: string, ctx: ProtocolContext): boolean {
    return !!this.endpoints.template(endpoint, ctx);
  }

  /** Throws an auth error before any network call when a required credential is missing. */
  assertCredentials(provider: ProviderSpec, ctx: ProtocolContext): void {
    if (this.auth.needsSecret && !ctx.key.secret && !provider.auth.optional && provider.auth.type !== 'none') {
      throw new UpstreamError(`provider ${provider.id} requires an API key`, 'auth');
    }
  }

  quotaHint(status: number, body: unknown): QuotaHint | undefined {
    for (const r of this.quota) {
      const h = r.fromError?.(status, body);
      if (h) return h;
    }
    return undefined;
  }

  async send(endpoint: string, ctx: ProtocolContext, opts: SendOptions = {}): Promise<SendResult> {
    // The lowest dispatch point: every upstream call of every path passes here, so a gated model is never sent.
    this.gates?.assert(ctx.provider.id, catalogueModel(ctx.model, this.modelTemplate));
    this.assertCredentials(ctx.provider, ctx);
    const body = opts.body === undefined ? undefined : isRaw(opts.body) ? opts.body : JSON.stringify(opts.body);
    const jsonBody = opts.body !== undefined && !isRaw(opts.body);
    const req: HttpRequest = {
      url: opts.absoluteUrl ?? this.url(endpoint, ctx, opts.vars),
      method: opts.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        accept: opts.accept ?? 'application/json',
        ...(jsonBody ? { 'content-type': 'application/json' } : {}),
        ...(ctx.provider.auth.staticHeaders ?? {}),
        ...this.staticHeaders,
        ...(opts.headers ?? {}),
      },
      body,
    };
    const f = ctx.fetch ?? fetch;
    if (!opts.anonymous) await this.auth.apply(req, { provider: ctx.provider, key: ctx.key, options: this.authOptions, fetch: f, now: (ctx.clock ?? Date.now)() });
    const ms = opts.timeoutMs ?? ctx.timeoutMs ?? 120_000;
    // Non-streaming: one total timeout (headers + body) and a first-byte (headers) timeout. Streaming: the
    // first-byte timeout for headers and the first chunk, then the idle timeout between chunks.
    const firstByteMs = Math.min(ctx.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_MS, ms);
    const total = opts.stream ? undefined : AbortSignal.timeout(ms);
    const ac = new AbortController();
    // Buffered calls only get it when the caller opts in (ctx.firstByteTimeoutMs): many providers send headers
    // only once a whole buffered answer is ready, so a default would cut off long, healthy completions.
    const headerMs = opts.stream ? firstByteMs : ctx.firstByteTimeoutMs !== undefined && ctx.bufferedFirstByte ? firstByteMs : undefined;
    const headerTimer = headerMs !== undefined ? setTimeout(() => ac.abort(new DOMException('no first byte (stalled)', 'TimeoutError')), headerMs) : undefined;
    const signal = AbortSignal.any([ac.signal, ...(total ? [total] : []), ...(ctx.signal ? [ctx.signal] : [])]);
    const started = performance.now();
    let res: Response;
    try {
      res = await f(req.url, { method: req.method, headers: req.headers, body: req.body as RequestInit["body"], signal });
    } catch (err) {
      const e = err as Error;
      const isTimeout = e.name === 'TimeoutError' || !!total?.aborted || (ac.signal.reason as Error | undefined)?.name === 'TimeoutError';
      throw new UpstreamError(`${isTimeout ? 'timeout' : 'network error'}: ${e.message}`, isTimeout ? 'timeout' : 'network');
    } finally {
      clearTimeout(headerTimer);
    }
    const latencyMs = performance.now() - started;
    if (opts.stream && res.ok && res.body) {
      const body = withIdleTimeout(res.body, ctx.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS, (reason) => ac.abort(reason), firstByteMs);
      res = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep text */
      }
      throw new UpstreamError(`upstream ${res.status}: ${extractMessage(parsed)}`, this.classifier.classify(res.status, parsed, res.headers), res.status, res.headers, parsed, this.quotaHint(res.status, parsed));
    }
    return { res, latencyMs };
  }

  async json<T = any>(endpoint: string, ctx: ProtocolContext, opts: SendOptions = {}): Promise<SendResult & { body: T }> {
    const r = await this.send(endpoint, ctx, opts);
    let body: T;
    try {
      body = (await r.res.json()) as T;
    } catch {
      throw new UpstreamError('upstream returned invalid JSON', 'server', r.res.status, r.res.headers);
    }
    return { ...r, body };
  }
}

let idCounter = 0;
export function genId(prefix = 'chatcmpl'): string {
  idCounter = (idCounter + 1) % 1e6;
  return `${prefix}-${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
