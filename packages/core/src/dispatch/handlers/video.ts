import { randomUUID } from 'node:crypto';
import type { DispatchResult, GateContext } from '../../gate/context.js';
import { GateError } from '../../gate/errors.js';
import type { Operation } from '../../gate/operation.js';
import type { ArtifactStore } from '../../gate/security/artifacts.js';
import type { OpResult } from '../protocol/protocol.js';
import type { ProtocolContext, VideoJob } from '../protocol/types.js';
import type { ScoredCandidate } from '../routing/types.js';
import type { HandlerDeps } from './handlers.js';
import { RoutedHandler } from './handlers.js';
import type { ModalityHandler } from './types.js';

interface VideoJobRecord {
  id: string;
  principal: string;
  /** Where the job lives: status and cancel go back to the same provider, key and model. */
  candidate: ScoredCandidate;
  upstreamId: string;
  /** The model the caller asked for (shown back; the serving provider is revealed only by routing headers). */
  requestedModel: string;
  createdAt: number;
  job: VideoJob;
  completedAt?: number;
  /** Signed suprov URL of the downloaded clip, once completed. */
  contentUrl?: string;
}

/** In-memory registry of video jobs (bounded, oldest first out). */
export class VideoJobs {
  private readonly jobs = new Map<string, VideoJobRecord>();
  constructor(private readonly max = 1_000) {}

  create(principal: string, requestedModel: string, candidate: ScoredCandidate, job: VideoJob): VideoJobRecord {
    const rec: VideoJobRecord = { id: `video_${randomUUID()}`, principal, candidate, upstreamId: job.id, requestedModel, createdAt: Date.now(), job };
    this.jobs.set(rec.id, rec);
    while (this.jobs.size > this.max) this.jobs.delete(this.jobs.keys().next().value!);
    return rec;
  }

  /** The caller's own job (another principal's id is indistinguishable from an unknown one). */
  owned(id: string, principal: string): VideoJobRecord {
    const rec = this.jobs.get(id);
    if (!rec || rec.principal !== principal) throw new GateError('video job not found', 404, 'not_found');
    return rec;
  }
}

/** The OpenAI-style job object returned to callers. Never carries upstream ids, URLs or provider identity. */
function view(rec: VideoJobRecord) {
  const j = rec.job;
  return {
    id: rec.id,
    object: 'video',
    model: rec.requestedModel,
    status: j.status,
    ...(j.progress !== undefined ? { progress: j.progress } : {}),
    created_at: Math.floor(rec.createdAt / 1000),
    ...(rec.completedAt ? { completed_at: Math.floor(rec.completedAt / 1000) } : {}),
    ...(j.error ? { error: { message: j.error } } : {}),
    ...(rec.contentUrl ? { content_url: rec.contentUrl } : {}),
  };
}

const done = Promise.resolve({ ok: true });
const TERMINAL: ReadonlySet<VideoJob['status']> = new Set(['completed', 'failed', 'cancelled']);

/** `POST /v1/videos`: routes to a video-capable model and registers the upstream job under a suprov id. */
export class VideoGenerationHandler extends RoutedHandler<'video-generation', 'video-generation'> {
  protected readonly protocolOp = 'video-generation' as const;
  constructor(
    deps: HandlerDeps,
    private readonly jobs: VideoJobs,
  ) {
    super(deps);
  }
  protected toResult(v: OpResult<'video-generation'>, ctx: GateContext, c: ScoredCandidate): DispatchResult {
    const rec = this.jobs.create(ctx.op.principal, ctx.op.requestedModel, c, v.job);
    return { body: view(rec), completion: done, usage: { inputTokens: 0, outputTokens: 0, requests: 1, reported: true } };
  }
}

/** Shared lookup + protocol call for the follow-up operations on an existing job. */
abstract class VideoJobHandler implements ModalityHandler {
  constructor(protected readonly deps: { jobs: VideoJobs; artifacts: ArtifactStore; fetch?: typeof fetch; timeoutMs?: number }) {}

  protected pctx(rec: VideoJobRecord, op: Operation<'video-status' | 'video-cancel'>): ProtocolContext {
    const c = rec.candidate;
    return { provider: c.provider, key: c.key, model: c.model.id, signal: op.context.signal, fetch: this.deps.fetch, timeoutMs: this.deps.timeoutMs };
  }

  protected abstract refresh(rec: VideoJobRecord, op: Operation<'video-status' | 'video-cancel'>): Promise<void>;

  async handle(ctx: GateContext): Promise<DispatchResult> {
    const op = ctx.op as Operation<'video-status' | 'video-cancel'>;
    const rec = this.deps.jobs.owned(op.payload.jobId, op.principal);
    await this.refresh(rec, op);
    if (TERMINAL.has(rec.job.status) && !rec.completedAt) rec.completedAt = Date.now();
    return { body: view(rec), completion: done };
  }
}

/** `GET /v1/videos/:id`: polls the upstream; a completed clip is downloaded once and served as a signed suprov URL. */
export class VideoStatusHandler extends VideoJobHandler {
  protected async refresh(rec: VideoJobRecord, op: Operation<'video-status'>): Promise<void> {
    if (TERMINAL.has(rec.job.status) && (rec.contentUrl || rec.job.status !== 'completed')) return;
    const r = await rec.candidate.protocol.run('video-status', { jobId: rec.upstreamId, withContent: true }, this.pctx(rec, op));
    rec.job = { ...r.job, id: rec.upstreamId };
    if (r.content && op.context.origin) rec.contentUrl = this.deps.artifacts.publish(r.content, op.context.origin);
  }
}

/** `POST /v1/videos/:id/cancel`. A job that already finished stays as it is. */
export class VideoCancelHandler extends VideoJobHandler {
  protected async refresh(rec: VideoJobRecord, op: Operation<'video-cancel'>): Promise<void> {
    if (TERMINAL.has(rec.job.status)) return;
    const r = await rec.candidate.protocol.run('video-cancel', { jobId: rec.upstreamId }, this.pctx(rec, op));
    rec.job = { ...r.job, id: rec.upstreamId };
  }
}
