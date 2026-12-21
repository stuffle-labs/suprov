import { randomUUID } from 'node:crypto';
import type { WorkflowTemplate } from '../../catalogue/schema.js';
import type { ImageEditRequest, ImageGenerationRequest, UploadedFile, WorkflowRunRequest } from '../../gate/operation.js';
import type { OperationCodec, OpResult, ProtocolParts } from '../protocol/protocol.js';
import { nowSec } from '../protocol/transport.js';
import { UpstreamError, type Artifact, type ProtocolContext, type WorkflowResult } from '../protocol/types.js';
import { blobOf, parseSize, sleep } from '../protocol/codecs/util.js';
import { instantiate } from './templates.js';

/** Runs a workflow template on some engine and returns its artifacts. Engines are strategies. */
export interface WorkflowEngine {
  readonly id: string;
  run(template: WorkflowTemplate, inputs: Record<string, string | number | boolean>, uploads: Record<string, UploadedFile>, ctx: ProtocolContext, parts: ProtocolParts): Promise<WorkflowResult>;
}

const MIME_BY_EXT: Record<string, Artifact['mime']> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac',
};
const KIND_BY_MIME_PREFIX: Record<string, Artifact['kind']> = { image: 'image', video: 'video', audio: 'audio' };

interface ComfyFileRef {
  filename: string;
  subfolder?: string;
  type?: string;
}

function mimeOf(filename: string): string {
  return MIME_BY_EXT[filename.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

/** Websocket messages that end a run; everything else is progress. */
type WsOutcome = 'done' | 'error' | undefined;
const WS_MESSAGES: Record<string, (data: any, promptId: string) => WsOutcome> = {
  executing: (d, id) => (d?.prompt_id === id && d?.node === null ? 'done' : undefined),
  execution_success: (d, id) => (d?.prompt_id === id ? 'done' : undefined),
  execution_error: (d, id) => (d?.prompt_id === id ? 'error' : undefined),
  execution_interrupted: (d, id) => (d?.prompt_id === id ? 'error' : undefined),
};

/**
 * ComfyUI engine: uploads inputs (`/upload/image`), submits the graph (`/prompt` with a client id), waits
 * for completion over `/ws` (falls back to polling `/history/{id}`), then downloads outputs (`/view`).
 */
export class ComfyWorkflowEngine implements WorkflowEngine {
  readonly id = 'comfyui';
  constructor(
    private readonly opts: { pollMs?: number; maxWaitMs?: number; websocket?: boolean } = {},
  ) {}

  async run(template: WorkflowTemplate, inputs: Record<string, string | number | boolean>, uploads: Record<string, UploadedFile>, ctx: ProtocolContext, parts: ProtocolParts): Promise<WorkflowResult> {
    const values = { ...inputs };
    for (const [param, file] of Object.entries(uploads)) values[param] = await this.upload(file, ctx, parts);
    const graph = instantiate(template, values);
    const clientId = randomUUID();
    const ws = this.opts.websocket === false ? undefined : await this.openSocket(parts.transport.url('ws', ctx, { clientId }));
    try {
      const { res, latencyMs, body } = await parts.transport.json<{ prompt_id?: string; node_errors?: Record<string, unknown>; error?: unknown }>('prompt', ctx, { body: { prompt: graph, client_id: clientId } });
      if (!body.prompt_id || (body.node_errors && Object.keys(body.node_errors).length)) {
        throw new UpstreamError(`comfyui rejected the workflow: ${JSON.stringify(body.node_errors ?? body.error).slice(0, 300)}`, 'client', 400);
      }
      const history = await this.wait(body.prompt_id, ws, ctx, parts);
      const artifacts = await this.download(history, ctx, parts);
      return { status: res.status, headers: res.headers, latencyMs, runId: body.prompt_id, artifacts };
    } finally {
      ws?.close();
    }
  }

  private async upload(file: UploadedFile, ctx: ProtocolContext, parts: ProtocolParts): Promise<string> {
    const form = new FormData();
    const ext = (file.sniffedType ?? 'image/png').split('/')[1] ?? 'png';
    form.set('image', blobOf(file), `suprov-${randomUUID()}.${ext}`);
    form.set('type', 'input');
    form.set('overwrite', 'true');
    const { body } = await parts.transport.json<{ name: string; subfolder?: string }>('upload', ctx, { body: form });
    return body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }

  private async openSocket(url: string): Promise<{ next: (promptId: string) => Promise<WsOutcome>; close: () => void } | undefined> {
    const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!WS) return undefined;
    const wsUrl = url.replace(/^http/, 'ws');
    return new Promise((resolve) => {
      let socket: WebSocket;
      try {
        socket = new WS(wsUrl);
      } catch {
        return resolve(undefined);
      }
      const queue: Array<{ type: string; data: unknown }> = [];
      let waiter: (() => void) | undefined;
      const timer = setTimeout(() => {
        socket.close();
        resolve(undefined);
      }, 3_000);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve({
          next: async (promptId) => {
            for (;;) {
              while (queue.length) {
                const m = queue.shift()!;
                const outcome = WS_MESSAGES[m.type]?.(m.data, promptId);
                if (outcome) return outcome;
              }
              if (socket.readyState > 1) return undefined;
              await new Promise<void>((r) => (waiter = r));
            }
          },
          close: () => socket.close(),
        });
      };
      socket.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          queue.push(JSON.parse(ev.data));
        } catch {
          return;
        }
        waiter?.();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        waiter?.();
        resolve(undefined);
      };
      socket.onclose = () => waiter?.();
    });
  }

  private async wait(promptId: string, ws: Awaited<ReturnType<ComfyWorkflowEngine['openSocket']>>, ctx: ProtocolContext, parts: ProtocolParts): Promise<any> {
    const started = Date.now();
    const maxWait = this.opts.maxWaitMs ?? 30 * 60_000;
    if (ws) {
      const outcome = await Promise.race([ws.next(promptId), sleep(maxWait, ctx.signal).then(() => undefined)]);
      if (outcome === 'error') throw new UpstreamError(`comfyui execution failed for ${promptId}`, 'server', 502);
    }
    for (;;) {
      const { body } = await parts.transport.json<Record<string, any>>('history', ctx, { vars: { id: promptId } });
      const entry = body[promptId];
      if (entry?.status?.status_str === 'error') throw new UpstreamError(`comfyui execution failed: ${JSON.stringify(entry.status.messages ?? []).slice(0, 300)}`, 'server', 502);
      if (entry?.outputs && (entry.status?.completed ?? true)) return entry;
      if (Date.now() - started > maxWait) throw new UpstreamError('comfyui run timed out', 'timeout');
      await sleep(this.opts.pollMs ?? 1_000, ctx.signal);
    }
  }

  private async download(history: any, ctx: ProtocolContext, parts: ProtocolParts): Promise<Artifact[]> {
    const refs: ComfyFileRef[] = [];
    for (const out of Object.values<Record<string, unknown>>(history.outputs ?? {})) {
      for (const list of Object.values(out)) {
        if (!Array.isArray(list)) continue;
        for (const ref of list as ComfyFileRef[]) if (ref?.filename && ref.type !== 'temp') refs.push(ref);
      }
    }
    const artifacts: Artifact[] = [];
    for (const ref of refs) {
      const { res } = await parts.transport.send('view', ctx, { vars: { filename: ref.filename, subfolder: ref.subfolder ?? '', type: ref.type ?? 'output' }, accept: '*/*' });
      const mime = (res.headers.get('content-type') ?? '').split(';')[0] || mimeOf(ref.filename);
      const resolved = mime === 'application/octet-stream' ? mimeOf(ref.filename) : mime;
      artifacts.push({ filename: ref.filename, mime: resolved, kind: KIND_BY_MIME_PREFIX[resolved.split('/')[0]] ?? 'file', data: new Uint8Array(await res.arrayBuffer()) });
    }
    return artifacts;
  }
}

function templateFor(parts: ProtocolParts, req: { model: string; workflow?: Record<string, unknown> }, model: string): WorkflowTemplate {
  if (req.workflow) return { name: 'custom', tags: [], params: {}, defaults: {}, workflow: req.workflow };
  const t = parts.provider.workflows?.find((w) => w.name === model);
  if (!t) throw new UpstreamError(`no workflow template "${model}" on ${parts.provider.id}`, 'client', 404);
  return t;
}

/** `workflow` operation on a workflow engine. */
export class WorkflowRunCodec implements OperationCodec<'workflow'> {
  readonly op = 'workflow' as const;
  readonly id: string;
  constructor(private readonly engine: WorkflowEngine) {
    this.id = `${engine.id}-workflow`;
  }
  run(req: WorkflowRunRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'workflow'>> {
    return this.engine.run(templateFor(parts, req, ctx.model), req.inputs ?? {}, req.image ? { image: req.image } : {}, ctx, parts);
  }
}

function imageInputs(req: ImageGenerationRequest, t: WorkflowTemplate): Record<string, string | number | boolean> {
  const { width, height } = parseSize(req.size, Number(t.defaults.width ?? 1024));
  const all: Record<string, string | number | boolean | undefined> = { prompt: req.prompt, negative_prompt: req.negative_prompt, seed: req.seed, steps: req.steps, width, height, batch_size: req.n };
  return Object.fromEntries(Object.entries(all).filter(([k, v]) => v !== undefined && t.params[k])) as Record<string, string | number | boolean>;
}

/** OpenAI image generation served by a workflow template. */
export class WorkflowImageCodec implements OperationCodec<'image-generation'> {
  readonly op = 'image-generation' as const;
  readonly id: string;
  constructor(private readonly engine: WorkflowEngine) {
    this.id = `${engine.id}-image`;
  }
  async run(req: ImageGenerationRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-generation'>> {
    const t = templateFor(parts, req, ctx.model);
    const r = await this.engine.run(t, imageInputs(req, t), {}, ctx, parts);
    return toImages(r);
  }
}

/** OpenAI image edit (img2img/inpaint) served by a workflow template with an `image` parameter. */
export class WorkflowImageEditCodec implements OperationCodec<'image-edit'> {
  readonly op = 'image-edit' as const;
  readonly id: string;
  constructor(private readonly engine: WorkflowEngine) {
    this.id = `${engine.id}-image-edit`;
  }
  async run(req: ImageEditRequest, ctx: ProtocolContext, parts: ProtocolParts): Promise<OpResult<'image-edit'>> {
    const t = templateFor(parts, req, ctx.model);
    if (!t.params.image) throw new UpstreamError(`workflow ${t.name} takes no input image`, 'client', 400);
    const uploads: Record<string, UploadedFile> = { image: req.image, ...(req.mask && t.params.mask ? { mask: req.mask } : {}) };
    return toImages(await this.engine.run(t, imageInputs(req, t), uploads, ctx, parts));
  }
}

function toImages(r: WorkflowResult) {
  const data = r.artifacts.filter((a) => a.kind === 'image').map((a) => ({ b64_json: Buffer.from(a.data).toString('base64'), mime: a.mime }));
  if (!data.length) throw new UpstreamError('workflow produced no images', 'server', 502);
  return { status: r.status, headers: r.headers, latencyMs: r.latencyMs, response: { created: nowSec(), data } };
}

