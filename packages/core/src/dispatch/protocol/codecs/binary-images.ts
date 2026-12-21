import type { ImageGenerationRequest } from '../../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol.js';
import { nowSec } from '../transport.js';
import { UpstreamError, type ImageData, type ProtocolContext } from '../types.js';
import { b64, imageDatum, parseSize } from './util.js';

/**
 * Reads an image response that is either raw bytes (`image/*`) or JSON carrying base64 under one of the
 * common keys (`result.image`, `image`, `images[]`, `artifacts[].base64`).
 */
export async function readImageResponse(res: Response): Promise<ImageData[]> {
  const ct = res.headers.get('content-type') ?? '';
  if (ct.startsWith('image/')) return [imageDatum(new Uint8Array(await res.arrayBuffer()), ct.split(';')[0])];
  const j = (await res.json()) as any;
  const root = j?.result ?? j;
  const candidates: unknown[] = [root?.image, ...(root?.images ?? []), ...(root?.artifacts ?? []).map((a: any) => a?.base64)];
  const data = candidates.filter((x): x is string => typeof x === 'string' && x.length > 0).map((s) => ({ b64_json: s.replace(/^data:[^,]+,/, ''), mime: 'image/png' }));
  if (!data.length) throw new UpstreamError('upstream returned no image', 'server', res.status, res.headers, j);
  return data;
}

/** JSON prompt in, image out (Cloudflare Workers AI `/ai/run/{model}`, HF text-to-image). */
export class PromptToImageCodec implements OperationCodec<'image-generation'> {
  readonly op = 'image-generation' as const;
  constructor(
    readonly id: string,
    private readonly shape: (req: ImageGenerationRequest) => Record<string, unknown>,
  ) {}
  async run(req: ImageGenerationRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-generation'>> {
    const n = Math.max(1, Math.min(req.n ?? 1, 4));
    const data: ImageData[] = [];
    let meta: { res: Response; latencyMs: number } | undefined;
    for (let i = 0; i < n; i++) {
      const r = await parts.transport.send('images', ctx, { body: parts.decorate(this.shape(req), ctx), accept: 'image/*, application/json' });
      data.push(...(await readImageResponse(r.res)));
      meta = r;
    }
    return { status: meta!.res.status, headers: meta!.res.headers, latencyMs: meta!.latencyMs, response: { created: nowSec(), data } };
  }
}

export const cloudflareImageShape = (req: ImageGenerationRequest) => {
  const { width, height } = parseSize(req.size);
  return { prompt: req.prompt, width, height, ...(req.negative_prompt ? { negative_prompt: req.negative_prompt } : {}), ...(req.steps ? { num_steps: req.steps } : {}), ...(req.seed !== undefined ? { seed: req.seed } : {}) };
};

export const hfImageShape = (req: ImageGenerationRequest) => {
  const { width, height } = parseSize(req.size);
  return { inputs: req.prompt, parameters: { width, height, ...(req.negative_prompt ? { negative_prompt: req.negative_prompt } : {}), ...(req.steps ? { num_inference_steps: req.steps } : {}), ...(req.seed !== undefined ? { seed: req.seed } : {}) } };
};

export { b64 };
