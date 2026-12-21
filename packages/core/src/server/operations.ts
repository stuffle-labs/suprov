import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import { z } from 'zod';
import { Tag } from '../catalogue/schema.js';
import { GateError } from '../gate/errors.js';
import type { Operation, OperationKind, OperationPayloads, UploadedFile } from '../gate/operation.js';
import type { PrivacyMode } from '../types.js';
import { clientId } from './middleware.js';

const ChatBody = z
  .object({
    model: z.string().default('auto'),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
            content: z.union([z.string(), z.array(z.object({ type: z.string() }).passthrough()), z.null()]).optional(),
          })
          .passthrough(),
      )
      .min(1),
    stream: z.boolean().optional(),
    tools: z.array(z.object({ type: z.literal('function'), function: z.object({ name: z.string() }).passthrough() }).passthrough()).optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
  })
  .passthrough();

const EmbeddingsBody = z
  .object({
    model: z.string().default('auto:embed'),
    input: z.union([z.string(), z.array(z.string()).min(1), z.array(z.number()), z.array(z.array(z.number()))]),
  })
  .passthrough();

const ImageBody = z
  .object({
    model: z.string().default('auto:image'),
    prompt: z.string().min(1).max(32_000),
    n: z.coerce.number().int().min(1).max(10).optional(),
    size: z.string().regex(/^\d{2,5}x\d{2,5}$|^auto$/).optional(),
    quality: z.string().optional(),
    style: z.string().optional(),
    response_format: z.enum(['b64_json', 'url']).optional(),
    negative_prompt: z.string().max(8_000).optional(),
    seed: z.coerce.number().int().nonnegative().optional(),
    steps: z.coerce.number().int().min(1).max(200).optional(),
    user: z.string().optional(),
  })
  .passthrough();

const SpeechBody = z.object({ model: z.string().default('auto:tts'), input: z.string().min(1).max(10_000), voice: z.string().optional(), response_format: z.string().optional(), speed: z.number().optional() });

const WorkflowBody = z.object({
  model: z.string().min(1),
  inputs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).prefault({}),
  workflow: z.record(z.string(), z.unknown()).optional(),
  /** data: URL or http(s) URL of an input image (http URLs are SSRF-checked by the gate). */
  image: z.string().optional(),
  wait: z.boolean().optional(),
});

const VideoBody = z
  .object({
    model: z.string().default('auto:video'),
    prompt: z.string().min(1).max(32_000),
    size: z.string().regex(/^\d{2,5}x\d{2,5}$/).optional(),
    seconds: z.coerce.number().positive().max(600).optional(),
    fps: z.coerce.number().int().min(1).max(120).optional(),
    seed: z.coerce.number().int().nonnegative().optional(),
    negative_prompt: z.string().max(8_000).optional(),
  })
  .strict();

const PRIVACY = new Set(['standard', 'no-train', 'local-only']);

/** Thrown for malformed requests; rendered as a 400 before anything enters the gate. */
export class BadRequest extends GateError {
  constructor(message: string) {
    super(message, 400, 'invalid_request');
  }
}

function zodMessage(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

function parse<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) throw new BadRequest(zodMessage(r.error));
  return r.data;
}

async function jsonBody(c: Context): Promise<{ raw: unknown; bytes: number }> {
  const text = await c.req.text();
  try {
    return { raw: JSON.parse(text), bytes: Buffer.byteLength(text) };
  } catch {
    throw new BadRequest('invalid JSON body');
  }
}

async function multipart(c: Context): Promise<Record<string, string | File>> {
  try {
    return (await c.req.parseBody({ all: false })) as Record<string, string | File>;
  } catch {
    throw new BadRequest('invalid multipart body');
  }
}

async function upload(field: string, v: unknown, expect: UploadedFile['expect']): Promise<UploadedFile | undefined> {
  if (!(v instanceof File)) return undefined;
  return { field, filename: v.name, declaredType: v.type || undefined, expect, data: new Uint8Array(await v.arrayBuffer()) };
}

function dataUrlUpload(field: string, url: string, expect: UploadedFile['expect']): UploadedFile | undefined {
  const m = /^data:([^;,]+)?;base64,(.*)$/s.exec(url);
  return m ? { field, declaredType: m[1], expect, data: new Uint8Array(Buffer.from(m[2], 'base64')) } : undefined;
}

/** Image URLs in chat messages (http(s) ones are SSRF-checked by the gate; data: URLs are inline). */
function chatUrls(messages: Array<{ content?: unknown }>): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content as Array<{ type?: string; image_url?: string | { url?: string } }>) {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (url && /^https?:/i.test(url)) out.push(url);
    }
  }
  return out;
}

function requireHeaderTags(c: Context): Tag[] {
  const h = c.req.header('x-suprov-require');
  if (!h) return [];
  const tags = h.split(',').map((t) => t.trim()).filter(Boolean);
  const bad = tags.filter((t) => !Tag.safeParse(t).success);
  if (bad.length) throw new BadRequest(`unknown capability tag(s) in x-suprov-require: ${bad.join(', ')}`);
  return tags as Tag[];
}

/** Builds the typed Operation envelope from an HTTP request. */
export function envelope<K extends OperationKind>(
  c: Context,
  kind: K,
  payload: OperationPayloads[K],
  extra: { model: string; bytes?: number; uploads?: UploadedFile[]; urls?: string[]; session?: string },
): Operation<K> {
  const privacyHeader = c.req.header('x-suprov-privacy');
  const url = new URL(c.req.url);
  return {
    id: randomUUID(),
    kind,
    principal: (c.get('principal') as string | undefined) ?? 'anonymous',
    claims: (c.get('claims') as Record<string, unknown> | undefined) ?? {},
    requestedModel: extra.model,
    payload,
    requirements: {
      tags: requireHeaderTags(c),
      privacy: privacyHeader && PRIVACY.has(privacyHeader) ? (privacyHeader as PrivacyMode) : undefined,
      sessionId: c.req.header('x-suprov-session') ?? extra.session,
    },
    context: {
      client: clientId(c),
      signal: c.req.raw.signal,
      receivedAt: Date.now(),
      origin: `${url.protocol}//${c.req.header('host') ?? url.host}`,
      uploads: extra.uploads ?? [],
      urls: extra.urls ?? [],
      bytes: extra.bytes ?? Number(c.req.header('content-length') ?? 0),
    },
  };
}

/** One builder per HTTP endpoint; each turns the request into an Operation. */
export const OPERATION_BUILDERS = {
  async chat(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(ChatBody, raw) as unknown as OperationPayloads['chat'];
    const kind = req.stream ? ('chat-stream' as const) : ('chat' as const);
    return envelope(c, kind, req, { model: req.model, bytes, urls: chatUrls(req.messages), session: typeof req.user === 'string' ? req.user : undefined });
  },
  async embeddings(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(EmbeddingsBody, raw) as unknown as OperationPayloads['embeddings'];
    return envelope(c, 'embeddings', req, { model: req.model, bytes, session: typeof req.user === 'string' ? req.user : undefined });
  },
  async imageGeneration(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(ImageBody, raw) as OperationPayloads['image-generation'];
    return envelope(c, 'image-generation', req, { model: req.model, bytes });
  },
  async imageEdit(c: Context) {
    const form = await multipart(c);
    const image = await upload('image', form.image ?? form['image[]'], 'image');
    if (!image) throw new BadRequest('image: a file is required');
    const mask = await upload('mask', form.mask, 'image');
    const fields = Object.fromEntries(Object.entries(form).filter(([, v]) => typeof v === 'string'));
    const req = parse(ImageBody.extend({ model: z.string().default('auto:image') }), fields) as OperationPayloads['image-generation'];
    return envelope(c, 'image-edit', { ...req, image, ...(mask ? { mask } : {}) }, { model: req.model, uploads: [image, ...(mask ? [mask] : [])] });
  },
  async transcription(c: Context) {
    const form = await multipart(c);
    const file = await upload('file', form.file, 'audio');
    if (!file) throw new BadRequest('file: an audio file is required');
    const str = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined);
    const format = str('response_format');
    if (format && !['json', 'text', 'verbose_json'].includes(format)) throw new BadRequest(`response_format ${format} is not supported`);
    const payload: OperationPayloads['audio-transcription'] = {
      model: str('model') ?? 'auto:transcribe',
      file,
      language: str('language'),
      prompt: str('prompt'),
      response_format: format as OperationPayloads['audio-transcription']['response_format'],
      temperature: str('temperature') ? Number(str('temperature')) : undefined,
    };
    return envelope(c, 'audio-transcription', payload, { model: payload.model, uploads: [file] });
  },
  async speech(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(SpeechBody, raw);
    return envelope(c, 'speech', req, { model: req.model, bytes });
  },
  async workflow(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(WorkflowBody, raw);
    const image = req.image ? dataUrlUpload('image', req.image, 'image') : undefined;
    if (req.image && !image) throw new BadRequest('image must be a base64 data: URL');
    const { image: _i, ...rest } = req;
    return envelope(c, 'workflow', { ...rest, ...(image ? { image } : {}) }, { model: req.model, bytes, uploads: image ? [image] : [] });
  },
  async workflowStatus(c: Context) {
    return envelope(c, 'workflow-status', { runId: c.req.param('id') ?? '' }, { model: '' });
  },
  async videoGeneration(c: Context) {
    const { raw, bytes } = await jsonBody(c);
    const req = parse(VideoBody, raw);
    return envelope(c, 'video-generation', req, { model: req.model, bytes });
  },
  async videoStatus(c: Context) {
    return envelope(c, 'video-status', { jobId: c.req.param('id') ?? '' }, { model: '' });
  },
  async videoCancel(c: Context) {
    return envelope(c, 'video-cancel', { jobId: c.req.param('id') ?? '' }, { model: '' });
  },
  async models(c: Context) {
    const tags = c.req.query('tags')?.split(',').filter(Boolean);
    const bad = (tags ?? []).filter((t) => !Tag.safeParse(t).success);
    if (bad.length) throw new BadRequest(`unknown tag(s): ${bad.join(', ')}`);
    return envelope(c, 'models', { tags: tags as Tag[] | undefined }, { model: '' });
  },
} satisfies Record<string, (c: Context) => Promise<Operation>>;
