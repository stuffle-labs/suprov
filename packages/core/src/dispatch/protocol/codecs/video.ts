import type { VideoGenerationRequest } from '../../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import type { ProtocolContext, VideoJob } from '../types.js';

type Job = Record<string, any>;

/** Upstream status words → the normalised job status (OpenAI uses queued/in_progress/completed/failed). */
const STATUS: Record<string, VideoJob['status']> = {
  queued: 'queued',
  pending: 'queued',
  in_progress: 'in_progress',
  running: 'in_progress',
  processing: 'in_progress',
  completed: 'completed',
  succeeded: 'completed',
  failed: 'failed',
  error: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
};

export function normaliseVideoJob(j: Job): VideoJob {
  const status = STATUS[String(j.status ?? '').toLowerCase()] ?? 'queued';
  const error = j.error ? String(j.error.message ?? j.error) : undefined;
  return { id: String(j.id ?? ''), status, ...(typeof j.progress === 'number' ? { progress: j.progress } : {}), ...(error ? { error } : {}) };
}

/** Typed request → OpenAI-style video body. Only declared parameters are forwarded. */
function createBody(req: VideoGenerationRequest, model: string): Record<string, unknown> {
  const body: Record<string, unknown> = { model, prompt: req.prompt };
  for (const k of ['size', 'seconds', 'fps', 'seed', 'negative_prompt'] as const) if (req[k] !== undefined) body[k] = req[k];
  return body;
}

/** `POST {base}/videos` (OpenAI videos API and compatible servers). */
export class OpenAIVideoCreateCodec implements OperationCodec<'video-generation'> {
  readonly id = 'openai-video-create';
  readonly op = 'video-generation' as const;
  async run(req: VideoGenerationRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'video-generation'>> {
    const { res, latencyMs, body } = await parts.transport.json<Job>('videos', ctx, { body: parts.decorate(createBody(req, ctx.model), ctx), timeoutMs: ctx.timeoutMs ?? 60_000 });
    return { status: res.status, headers: res.headers, latencyMs, job: normaliseVideoJob(body) };
  }
}

/**
 * `GET {base}/videos/{id}`; when the job completed and the caller asks for it, downloads `{base}/videos/{id}/content`
 * with the key's credentials (never an upstream-supplied absolute URL).
 */
export class OpenAIVideoStatusCodec implements OperationCodec<'video-status'> {
  readonly id = 'openai-video-status';
  readonly op = 'video-status' as const;
  async run(req: { jobId: string; withContent?: boolean }, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'video-status'>> {
    const vars = { id: req.jobId };
    const { res, latencyMs, body } = await parts.transport.json<Job>('video', ctx, { vars, timeoutMs: ctx.timeoutMs ?? 30_000 });
    const job = normaliseVideoJob({ id: req.jobId, ...body });
    if (!req.withContent || job.status !== 'completed') return { status: res.status, headers: res.headers, latencyMs, job };
    const r = await parts.transport.send('video-content', ctx, { vars, accept: 'video/*', timeoutMs: ctx.timeoutMs ?? 10 * 60_000 });
    const mime = (r.res.headers.get('content-type') ?? 'video/mp4').split(';')[0];
    const data = new Uint8Array(await r.res.arrayBuffer());
    return { status: res.status, headers: res.headers, latencyMs, job, content: { filename: `${req.jobId}.${mime.split('/')[1] ?? 'mp4'}`, mime, kind: 'video', data } };
  }
}

/** `POST {base}/videos/{id}/cancel`. */
export class OpenAIVideoCancelCodec implements OperationCodec<'video-cancel'> {
  readonly id = 'openai-video-cancel';
  readonly op = 'video-cancel' as const;
  async run(req: { jobId: string }, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'video-cancel'>> {
    const { res, latencyMs, body } = await parts.transport.json<Job>('video-cancel', ctx, { method: 'POST', vars: { id: req.jobId }, timeoutMs: ctx.timeoutMs ?? 30_000 });
    return { status: res.status, headers: res.headers, latencyMs, job: normaliseVideoJob({ id: req.jobId, status: 'cancelled', ...body }) };
  }
}
