import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { GateContext } from '../gate/context.js';
import { GateError, toGateError } from '../gate/errors.js';
import { RouterError } from '../dispatch/routing/router.js';
import type { Gateway } from '../gateway.js';
import type { ChatChunk } from '../types.js';
import { openaiError } from './middleware.js';

/** Whether this caller may see which provider/model served it (config and edition must both allow it). */
function exposeRouting(c: Context, gw: Gateway): boolean {
  if (!gw.config.exposeRoutingHeaders) return false;
  return revealModel(c, gw);
}

/** Provider-qualified model names in bodies are hidden only when the edition says so for this caller. */
function revealModel(c: Context, gw: Gateway): boolean {
  return gw.edition.exposeRouting ? gw.edition.exposeRouting(c.get('claims') as Record<string, unknown> | undefined) : true;
}

const GENERIC_MESSAGES: Record<string, string> = {
  no_capacity: 'no capacity is available for this model right now',
  model_not_found: 'model not available',
  no_eligible_provider: 'no eligible provider for this request',
  upstream_rejected: 'the request was rejected upstream',
  upstream_failed: 'the request failed upstream',
};

/** Removes fields that can identify the upstream (OpenRouter's `provider`, fingerprints, provider-issued ids). */
function scrub<T extends object>(obj: T, reveal: boolean, id: string | undefined): T {
  if (reveal) return obj;
  const { provider: _p, system_fingerprint: _f, ...rest } = obj as Record<string, unknown>;
  return (id && 'id' in rest ? { ...rest, id } : rest) as T;
}

function errorType(status: number): string {
  if (status === 429) return 'rate_limit_error';
  if (status === 401) return 'authentication_error';
  return status >= 500 ? 'api_error' : 'invalid_request_error';
}

/** Renders any gate failure as an OpenAI-style error. */
export function renderError(c: Context, gw: Gateway, err: unknown, requestId?: string) {
  if (requestId) c.header('x-request-id', requestId);
  const e = toGateError(err);
  if (e.retryAfterSec) c.header('retry-after', String(Math.max(1, Math.ceil(e.retryAfterSec))));
  let extra: Record<string, unknown> | undefined;
  let message = e.message;
  if (e instanceof RouterError) {
    if (e.details.retryAt) c.header('retry-after', String(Math.max(1, Math.ceil((e.details.retryAt - Date.now()) / 1000))));
    const expose = exposeRouting(c, gw);
    if (expose && e.details.attempts) c.header('x-suprov-attempts', String(e.details.attempts.length));
    if (expose) extra = { suprov: { rejected: e.details.rejected?.slice(0, 50), attempts: e.details.attempts?.map(({ provider, model, ok, status, kind, message }) => ({ provider, model, ok, status, kind, message })) } };
    if (!revealModel(c, gw)) message = GENERIC_MESSAGES[e.code] ?? 'the request could not be served';
  }
  return openaiError(c, e.status, message, e.type ?? errorType(e.status), e.code, extra);
}

function setRoutingHeaders(c: Context, gw: Gateway, ctx: GateContext) {
  c.header('x-request-id', ctx.op.id);
  const o = ctx.result?.outcome;
  if (!o || !exposeRouting(c, gw)) return;
  c.header('x-suprov-provider', o.candidate.provider.id);
  c.header('x-suprov-model', `${o.candidate.provider.id}/${o.candidate.model.id}`);
  c.header('x-suprov-attempts', String(o.attempts.length));
}

/** Result body with the public model name substituted and upstream identity scrubbed when required. */
function publicBody(c: Context, gw: Gateway, ctx: GateContext, body: unknown, prefix: string): unknown {
  const o = ctx.result?.outcome;
  if (!o || !body || typeof body !== 'object' || Array.isArray(body) || body instanceof Uint8Array) return body;
  const reveal = revealModel(c, gw);
  const withModel = 'model' in (body as object) ? { ...(body as object), model: reveal ? `${o.candidate.provider.id}/${o.candidate.model.id}` : ctx.op.requestedModel } : body;
  // Kinds whose `id` is a suprov-issued handle the caller needs later (video jobs) keep it.
  return scrub(withModel as object, reveal, KEEP_ID.has(ctx.op.kind) ? undefined : `${prefix}-${ctx.op.id}`);
}

const ID_PREFIX: Record<string, string> = { chat: 'chatcmpl', 'chat-stream': 'chatcmpl', embeddings: 'emb' };
const KEEP_ID: ReadonlySet<string> = new Set(['video-generation', 'video-status', 'video-cancel']);

/** Renders a finished gate context: error, SSE stream, binary, text or JSON. */
export function renderResult(c: Context, gw: Gateway, ctx: GateContext) {
  if (ctx.error) return renderError(c, gw, ctx.error, ctx.op.id);
  const r = ctx.result!;
  setRoutingHeaders(c, gw, ctx);
  if (r.stream) return renderStream(c, gw, ctx);
  if (r.body instanceof Uint8Array) return c.body(r.body as Uint8Array<ArrayBuffer>, (r.status ?? 200) as 200, { 'content-type': r.contentType ?? 'application/octet-stream' });
  if (typeof r.body === 'string') return c.body(r.body, (r.status ?? 200) as 200, { 'content-type': r.contentType ?? 'text/plain; charset=utf-8' });
  return c.json(publicBody(c, gw, ctx, r.body, ID_PREFIX[ctx.op.kind] ?? 'res') as object, (r.status ?? 200) as 200);
}

function renderStream(c: Context, gw: Gateway, ctx: GateContext) {
  const r = ctx.result!;
  const o = r.outcome!;
  const reveal = revealModel(c, gw);
  const modelName = reveal ? `${o.candidate.provider.id}/${o.candidate.model.id}` : ctx.op.requestedModel;
  const id = `chatcmpl-${ctx.op.id}`;
  return streamSSE(c, async (stream) => {
    let sawUsage = false;
    try {
      for await (const chunk of r.stream as AsyncIterable<ChatChunk>) {
        if (chunk.usage) sawUsage = true;
        await stream.writeSSE({ data: JSON.stringify(scrub({ ...chunk, model: modelName }, reveal, id)) });
      }
      await r.completion;
      if (!sawUsage && r.usage) {
        const usage = { prompt_tokens: r.usage.inputTokens, completion_tokens: r.usage.outputTokens, total_tokens: r.usage.inputTokens + r.usage.outputTokens };
        await stream.writeSSE({ data: JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: modelName, choices: [], usage }) });
      }
      await stream.writeSSE({ data: '[DONE]' });
    } catch (err) {
      gw.logger.warn('stream aborted mid-flight', { requestId: ctx.op.id, error: err as Error });
      await stream.writeSSE({ data: JSON.stringify({ error: { message: 'upstream stream failed', type: 'api_error', code: 'stream_interrupted' } }) });
    }
  });
}

export { GateError };
