import type { ImageGenerationRequest, TranscriptionRequest } from '../../../gate/operation.js';
import type { OperationCodec, ProtocolOp, OpRequest, OpResult, ProtocolParts } from '../protocol.js';
import { nowSec } from '../transport.js';
import { UpstreamError, type ImageData, type ProtocolContext } from '../types.js';
import { readImageResponse } from './binary-images.js';
import { blobOf, parseSize, sleep } from './util.js';

/**
 * A provider's asynchronous job API described as data + small functions: how to submit, where to poll,
 * when the job is done or failed, and how to turn the final job into an OpenAI-shaped result.
 * The polling loop lives once in AsyncJobCodec; profiles never contain a loop.
 */
export interface JobProfile<K extends ProtocolOp> {
  id: string;
  op: K;
  /** Optional pre-step (e.g. upload audio) returning variables for the submit body. */
  prepare?(req: OpRequest<K>, ctx: ProtocolContext, parts: ProtocolParts): Promise<Record<string, string>>;
  submitEndpoint: string;
  submitBody(req: OpRequest<K>, ctx: ProtocolContext, vars: Record<string, string>): unknown;
  submitHeaders?: Record<string, string>;
  /** Absolute polling URL from the submit response, or an endpoint name + vars. */
  poll(job: any, ctx: ProtocolContext): { url: string } | { endpoint: string; vars: Record<string, string> };
  status(job: any): 'done' | 'failed' | 'pending';
  error(job: any): string;
  /** Optional separate result fetch once done (fal `response_url`). */
  resultUrl?(job: any, submitted: any): string | undefined;
  result(job: any, req: OpRequest<K>, ctx: ProtocolContext, parts: ProtocolParts): Promise<Omit<OpResult<K>, 'status' | 'headers' | 'latencyMs'>>;
  intervalMs?: number;
}

export class AsyncJobCodec<K extends ProtocolOp> implements OperationCodec<K> {
  readonly id: string;
  readonly op: K;
  constructor(
    private readonly profile: JobProfile<K>,
    private readonly maxWaitMs = 10 * 60_000,
  ) {
    this.id = profile.id;
    this.op = profile.op;
  }

  async run(req: OpRequest<K>, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<K>> {
    const p = this.profile;
    const vars = (await p.prepare?.(req, ctx, parts)) ?? {};
    const submitted = await parts.transport.json(p.submitEndpoint, ctx, { body: p.submitBody(req, ctx, vars), headers: p.submitHeaders });
    let job = submitted.body;
    const started = Date.now();
    let interval = p.intervalMs ?? 250;
    while (p.status(job) === 'pending') {
      if (Date.now() - started > this.maxWaitMs) throw new UpstreamError(`${p.id}: job did not finish in time`, 'timeout');
      await sleep(interval, ctx.signal);
      interval = Math.min(interval * 1.5, 5_000);
      const target = p.poll(job, ctx);
      const r = 'url' in target ? await parts.transport.json('poll', ctx, { absoluteUrl: target.url }) : await parts.transport.json(target.endpoint, ctx, { vars: target.vars });
      job = { ...job, ...r.body };
    }
    if (p.status(job) === 'failed') throw new UpstreamError(`${p.id}: ${p.error(job)}`, 'server', 502, submitted.res.headers, job);
    const resultUrl = p.resultUrl?.(job, submitted.body);
    if (resultUrl) job = { ...job, ...(await parts.transport.json('result', ctx, { absoluteUrl: resultUrl })).body };
    const out = await p.result(job, req, ctx, parts);
    return { status: submitted.res.status, headers: submitted.res.headers, latencyMs: submitted.latencyMs, ...out } as OpResult<K>;
  }
}

/** Downloads upstream-hosted result images into base64 (results are returned inline or via suprov URLs). */
async function fetchImages(urls: string[], ctx: ProtocolContext, parts: ProtocolParts): Promise<ImageData[]> {
  const out: ImageData[] = [];
  for (const url of urls) out.push(...(await readImageResponse((await parts.transport.send('download', ctx, { absoluteUrl: url, anonymous: true, accept: 'image/*' })).res)));
  return out;
}

const asList = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : typeof x === 'string' ? [x] : []);

/** Replicate predictions: `POST /models/{owner}/{name}/predictions`, poll `urls.get`. */
export const replicateImageProfile: JobProfile<'image-generation'> = {
  id: 'replicate-prediction',
  op: 'image-generation',
  submitEndpoint: 'images',
  submitHeaders: { prefer: 'wait=5' },
  submitBody: (req: ImageGenerationRequest) => {
    const { width, height } = parseSize(req.size);
    return { input: { prompt: req.prompt, width, height, num_outputs: req.n ?? 1, ...(req.negative_prompt ? { negative_prompt: req.negative_prompt } : {}), ...(req.seed !== undefined ? { seed: req.seed } : {}) } };
  },
  poll: (job) => ({ url: job.urls?.get }),
  status: (job) => (job.status === 'succeeded' ? 'done' : job.status === 'failed' || job.status === 'canceled' ? 'failed' : 'pending'),
  error: (job) => String(job.error ?? job.status),
  result: async (job, _req, ctx, parts) => ({ response: { created: nowSec(), data: await fetchImages(asList(job.output), ctx, parts) } }),
};

/** fal-style queue: `POST queue.fal.run/{model}`, poll `status_url`, then GET `response_url`. */
export const falQueueImageProfile: JobProfile<'image-generation'> = {
  id: 'fal-queue',
  op: 'image-generation',
  submitEndpoint: 'images',
  submitBody: (req: ImageGenerationRequest) => {
    const { width, height } = parseSize(req.size);
    return { prompt: req.prompt, image_size: { width, height }, num_images: req.n ?? 1, ...(req.negative_prompt ? { negative_prompt: req.negative_prompt } : {}), ...(req.seed !== undefined ? { seed: req.seed } : {}) };
  },
  poll: (job) => ({ url: job.status_url }),
  status: (job) => (job.images ? 'done' : job.status === 'COMPLETED' ? 'done' : job.status === 'FAILED' || job.status === 'ERROR' ? 'failed' : 'pending'),
  error: (job) => String(job.error ?? job.status),
  resultUrl: (job, submitted) => (job.images ? undefined : (job.response_url ?? submitted.response_url)),
  result: async (job, _req, ctx, parts) => ({ response: { created: nowSec(), data: await fetchImages((job.images ?? []).map((i: { url: string }) => i.url), ctx, parts) } }),
};

/** AssemblyAI: upload bytes → `POST /transcript` → poll `GET /transcript/{id}`. */
export const assemblyaiTranscriptionProfile: JobProfile<'audio-transcription'> = {
  id: 'assemblyai-transcript',
  op: 'audio-transcription',
  async prepare(req: TranscriptionRequest, ctx, parts) {
    const r = await parts.transport.json<{ upload_url: string }>('upload', ctx, { body: req.file.data, headers: { 'content-type': 'application/octet-stream' } });
    return { audio_url: r.body.upload_url };
  },
  submitEndpoint: 'transcriptions',
  submitBody: (req: TranscriptionRequest, ctx, vars) => ({ audio_url: vars.audio_url, speech_model: ctx.model, ...(req.language ? { language_code: req.language } : { language_detection: true }) }),
  poll: (job) => ({ endpoint: 'transcript', vars: { id: String(job.id) } }),
  status: (job) => (job.status === 'completed' ? 'done' : job.status === 'error' ? 'failed' : 'pending'),
  error: (job) => String(job.error ?? 'transcription failed'),
  result: async (job) => ({ response: { text: job.text ?? '', language: job.language_code, duration: job.audio_duration }, durationSec: job.audio_duration }),
};

export { blobOf };
