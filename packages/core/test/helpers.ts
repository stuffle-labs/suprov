import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Gateway, ProviderSpec, SqliteStore, SuprovConfig, silentLogger, type ModelHintInput, type ProviderSpecInput, type SuprovConfigInput } from '../src/index.js';

export interface FakeCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: any;
  raw: Buffer;
}

export type FakeBehavior = (call: FakeCall, res: ServerResponse) => void | Promise<void>;

export interface FakeUpstream {
  url: string;
  port: number;
  calls: FakeCall[];
  chatCalls(): FakeCall[];
  setBehavior(b: FakeBehavior): void;
  /** Makes the upstream list these model ids (answers model-listing paths before the behaviour runs). */
  setModels(ids: string[] | undefined): void;
  close(): Promise<void>;
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export function completion(content: string, model = 'm', usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }) {
  return {
    id: 'cmpl-1',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  };
}

export function sse(res: ServerResponse, events: unknown[], headers: Record<string, string> = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
  for (const e of events) res.write(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
  res.end();
}

/** One model-listing body that satisfies every listing shape (OpenAI, Cloudflare, Cohere, Bedrock, watsonx, Deepgram, Vertex). */
export function listingBody(ids: string[]) {
  return {
    object: 'list',
    data: ids.map((id) => ({ id, object: 'model' })),
    result: ids.map((name) => ({ name })),
    modelSummaries: ids.map((modelId) => ({ modelId })),
    resources: ids.map((model_id) => ({ model_id })),
    stt: ids.map((canonical_name) => ({ canonical_name })),
    publisherModels: ids.map((id) => ({ name: `publishers/google/models/${id}` })),
  };
}

/** Model-listing paths of the listing shapes above. */
export const LISTING_PATH = /\/(models|models\/search|foundation-models|foundation_model_specs)$/;

/** Default OpenAI-compatible behaviour: models list, chat (stream + non-stream), embeddings. */
export const okBehavior =
  (models: string[] = ['m'], headers: Record<string, string> = {}): FakeBehavior =>
  (call, res) => {
    if (LISTING_PATH.test(call.path)) return json(res, 200, listingBody(models), headers);
    if (call.path.endsWith('/embeddings')) {
      const n = Array.isArray(call.body.input) ? call.body.input.length : 1;
      return json(res, 200, { object: 'list', model: call.body.model, data: Array.from({ length: n }, (_, index) => ({ object: 'embedding', index, embedding: [0.1, 0.2] })), usage: { prompt_tokens: 3, total_tokens: 3 } }, headers);
    }
    if (call.path.endsWith('/chat/completions')) {
      if (call.body.stream) {
        const base = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: call.body.model };
        return sse(
          res,
          [
            { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: { content: 'Hel' }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            { ...base, choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
            '[DONE]',
          ],
          headers,
        );
      }
      return json(res, 200, completion('hello from ' + call.body.model, call.body.model), headers);
    }
    json(res, 404, { error: { message: 'not found' } });
  };

export async function fakeUpstream(behavior: FakeBehavior = okBehavior(), onUpgrade?: (req: IncomingMessage, socket: import('node:net').Socket) => void): Promise<FakeUpstream> {
  const calls: FakeCall[] = [];
  let b = behavior;
  let listed: string[] | undefined;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const text = raw.toString('utf8');
      let body: any = undefined;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
      const u = new URL(req.url ?? '/', 'http://x');
      const call = { method: req.method ?? 'GET', path: u.pathname, query: u.searchParams, headers: req.headers, body, raw };
      calls.push(call);
      try {
        if (listed && LISTING_PATH.test(call.path)) return json(res, 200, listingBody(listed));
        await b(call, res);
      } catch (err) {
        if (!res.headersSent) json(res, 500, { error: { message: String(err) } });
      }
    });
  });
  if (onUpgrade) server.on('upgrade', (req, socket) => onUpgrade(req, socket as import('node:net').Socket));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    calls,
    chatCalls: () => calls.filter((c) => c.path.endsWith('/chat/completions')),
    setBehavior: (nb) => (b = nb),
    setModels: (ids) => (listed = ids),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** A test model: the fake upstream lists `id`; the rest becomes a catalogue `modelHints` entry for it. */
export type TestModel = Omit<ModelHintInput, 'match'> & { id: string };

/** Hints (exact-id matches) carrying the metadata of test models. Hints only enrich what discovery lists. */
export const hintsOf = (models: TestModel[]): ModelHintInput[] => models.map(({ id, ...rest }) => ({ match: id, ...rest }));

export function spec(overrides: Omit<Partial<ProviderSpecInput>, 'models'> & { id: string; models?: TestModel[] }): ProviderSpec {
  const { models = [{ id: 'm', capabilities: { chat: true, tools: true }, qualityTier: 2 }], ...rest } = overrides;
  return ProviderSpec.parse({
    displayName: overrides.id,
    baseUrl: 'http://127.0.0.1:1/v1',
    apiStyle: 'openai',
    auth: { type: 'bearer' },
    freeTier: 'daily',
    policy: { trainsOnFreeData: false, cardRequired: false, commercialUseAllowedOnFree: true },
    status: 'verified',
    ...rest,
    modelHints: [...hintsOf(models), ...(rest.modelHints ?? [])],
  });
}

export const TEST_TOKEN = 'spv_test_token_value_123456';

export interface TestGateway {
  gw: Gateway;
  store: SqliteStore;
  dir: string;
  cleanup(): Promise<void>;
}

const tmpRoot = join(process.cwd(), '.test-tmp');

export async function makeGateway(opts: { providers: ProviderSpec[]; config?: Partial<SuprovConfigInput>; clock?: () => number; dbPath?: string; dir?: string } = { providers: [] }): Promise<TestGateway> {
  mkdirSync(tmpRoot, { recursive: true });
  const dir = opts.dir ?? mkdtempSync(join(tmpRoot, 'gw-'));
  const store = new SqliteStore(opts.dbPath ?? join(dir, 'suprov.db'));
  const config = SuprovConfig.parse({
    accessToken: TEST_TOKEN,
    discoverLocal: false,
    poller: { enabled: false },
    clientRateLimitPerMin: 0,
    ...(opts.config ?? {}),
  });
  const gw = new Gateway({ config, store, masterKey: MASTER, home: dir, providers: opts.providers, logger: silentLogger, clock: opts.clock });
  await gw.init();
  return {
    gw,
    store,
    dir,
    cleanup: async () => {
      await gw.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const MASTER = randomBytes(32);

export function authed(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { authorization: `Bearer ${TEST_TOKEN}`, 'content-type': 'application/json', ...(init.headers ?? {}) } };
}

// ── gate-level helpers: every call goes through gw.execute (the single gate) ──

import { buildOperation, type BuildOptions, type ChatRequest, type EmbeddingsRequest, type OperationKind, type OperationPayloads } from '../src/index.js';

/** Runs an operation through the gate; throws the normalised error, else returns the result + outcome. */
export async function viaGate<K extends OperationKind>(gw: Gateway, kind: K, payload: OperationPayloads[K], o: BuildOptions = {}) {
  const ctx = await gw.execute(buildOperation(kind, payload, o) as never);
  if (ctx.error) throw ctx.error;
  const out = ctx.result!.outcome!;
  return { ...out, result: ctx.result!, ctx };
}

export const chat = (gw: Gateway, req: ChatRequest, o: BuildOptions = {}) => viaGate(gw, 'chat', req, o);
export const embed = (gw: Gateway, req: EmbeddingsRequest, o: BuildOptions = {}) => viaGate(gw, 'embeddings', req, o);

// ── binary fixtures ──

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(56).fill(0)]);
export const WAV = new Uint8Array([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WAVE'), ...new Array(16_000 * 2).fill(0)]);

export function bytes(res: ServerResponse, status: number, data: Uint8Array, type: string) {
  res.writeHead(status, { 'content-type': type });
  res.end(Buffer.from(data));
}

/** Minimal server-side WebSocket: completes the handshake and returns a text-frame sender. */
export function acceptWebSocket(req: IncomingMessage, socket: import('node:net').Socket): { send: (data: unknown) => void; close: () => void } {
  const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  return {
    send(data) {
      const payload = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
      const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
      if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
    },
    close() {
      socket.destroy();
    },
  };
}
