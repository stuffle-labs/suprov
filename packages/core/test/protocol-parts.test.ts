import { generateKeyPairSync, createVerify } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HttpStatusClassifier,
  AnthropicToolCodec,
  BedrockEventStreamDecoder,
  BedrockToolCodec,
  CohereToolCodec,
  encodeEventStreamFrame,
  GeminiToolCodec,
  GoogleServiceAccountAuth,
  IamTokenExchangeAuth,
  OpenAIToolCodec,
  serviceAccountAssertion,
  signSigV4,
  type ChatMessage,
  type HttpRequest,
  type ToolCall,
  type ToolCallCodec,
  type ToolDef,
} from '../src/index.js';
import { fakeUpstream, json, spec } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const TOOLS: ToolDef[] = [
  { type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: {} } } },
];
// Parallel calls: two calls in one assistant turn, order preserved.
const CALLS: ToolCall[] = [
  { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Pune"}' } },
  { id: 'call_2', type: 'function', function: { name: 'get_time', arguments: '{}' } },
];

describe('tool-call codecs round-trip OpenAI tool calls across wire formats', () => {
  const codecs: ToolCallCodec[] = [new OpenAIToolCodec(), new AnthropicToolCodec(), new GeminiToolCodec(), new CohereToolCodec(), new BedrockToolCodec()];

  it.each(codecs.map((c) => [c.id, c] as const))('%s: parallel calls survive encode → decode', (_id, codec) => {
    const decoded = codec.decodeCalls(codec.encodeCalls(CALLS));
    expect(decoded.map((c) => c.function.name)).toEqual(['get_weather', 'get_time']);
    expect(decoded.map((c) => JSON.parse(c.function.arguments))).toEqual([{ city: 'Pune' }, {}]);
    // Gemini has no call ids on the wire; every other format keeps them.
    if (codec.id !== 'gemini') expect(decoded.map((c) => c.id)).toEqual(['call_1', 'call_2']);
  });

  it.each(codecs.map((c) => [c.id, c] as const))('%s: tool results survive encode → decode', (_id, codec) => {
    const msg: ChatMessage = { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '{"temp":31}' };
    const back = codec.decodeResult(codec.encodeResult(msg));
    expect(back.role).toBe('tool');
    expect(JSON.parse(String(back.content))).toEqual({ temp: 31 });
    expect(back.tool_call_id).toBe(codec.id === 'gemini' ? 'get_weather' : 'call_1');
  });

  it('encodes tool definitions and choices in each native shape', () => {
    expect(new AnthropicToolCodec().encodeTools(TOOLS, { type: 'function', function: { name: 'get_time' } })).toMatchObject({ tools: [{ name: 'get_weather', input_schema: { type: 'object' } }, { name: 'get_time' }], tool_choice: { type: 'tool', name: 'get_time' } });
    expect(new AnthropicToolCodec().encodeTools(TOOLS, 'none')).toEqual({});
    expect(new GeminiToolCodec().encodeTools(TOOLS, 'required')).toMatchObject({ tools: [{ functionDeclarations: [{ name: 'get_weather' }, { name: 'get_time' }] }], toolConfig: { functionCallingConfig: { mode: 'ANY' } } });
    expect(new CohereToolCodec().encodeTools(TOOLS, 'required')).toMatchObject({ tool_choice: 'REQUIRED' });
    expect(new BedrockToolCodec().encodeTools(TOOLS, 'auto')).toMatchObject({ toolConfig: { tools: [{ toolSpec: { name: 'get_weather', inputSchema: { json: { type: 'object' } } } }, { toolSpec: { name: 'get_time' } }], toolChoice: { auto: {} } } });
    expect(new OpenAIToolCodec().encodeTools(TOOLS, 'auto')).toEqual({ tools: TOOLS, tool_choice: 'auto' });
  });

  it('cross-format: Anthropic tool_use → OpenAI → Bedrock toolUse → OpenAI is lossless', () => {
    const fromAnthropic = new AnthropicToolCodec().decodeCalls([
      { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Goa' } },
      { type: 'tool_use', id: 'tu_2', name: 'get_time', input: {} },
    ]);
    const bedrock = new BedrockToolCodec();
    expect(bedrock.decodeCalls(bedrock.encodeCalls(fromAnthropic))).toEqual(fromAnthropic);
  });
});

describe('AWS SigV4 signer', () => {
  // AWS published test vector (IAM ListUsers example, "Create a signed AWS API request").
  it('matches the published example signature', () => {
    const headers = signSigV4(
      { method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' } },
      { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      { region: 'us-east-1', service: 'iam', now: new Date('2015-08-30T12:36:00Z') },
    );
    expect(headers['x-amz-date']).toBe('20150830T123600Z');
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
  });

  it('signs session tokens and double-encodes path segments (Bedrock model ids contain ":")', () => {
    const h = signSigV4(
      { method: 'POST', url: 'https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-v1%3A0/converse', headers: { 'content-type': 'application/json' }, body: '{}' },
      { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'tok' },
      { region: 'us-east-1', service: 'bedrock', now: new Date('2026-01-01T00:00:00Z') },
    );
    expect(h['x-amz-security-token']).toBe('tok');
    expect(h.authorization).toMatch(/SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
  });
});

describe('Bedrock event-stream decoding', () => {
  const stream = (frames: Uint8Array[], split = 7) => {
    const all = Buffer.concat(frames.map((f) => Buffer.from(f)));
    return new ReadableStream<Uint8Array>({
      start(c) {
        // Deliver in awkward slices to exercise frame reassembly.
        for (let i = 0; i < all.length; i += split) c.enqueue(new Uint8Array(all.subarray(i, i + split)));
        c.close();
      },
    });
  };
  const ev = (type: string, payload: unknown) => encodeEventStreamFrame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, JSON.stringify(payload));

  it('reassembles frames split across chunks and verifies CRCs', async () => {
    const out = [];
    for await (const e of new BedrockEventStreamDecoder().decode(stream([ev('messageStart', { role: 'assistant' }), ev('contentBlockDelta', { delta: { text: 'Hi' }, contentBlockIndex: 0 })]))) out.push(e);
    expect(out).toEqual([
      { event: 'messageStart', data: { role: 'assistant' }, raw: '{"role":"assistant"}' },
      { event: 'contentBlockDelta', data: { delta: { text: 'Hi' }, contentBlockIndex: 0 }, raw: '{"delta":{"text":"Hi"},"contentBlockIndex":0}' },
    ]);
  });

  it('rejects corrupted frames and surfaces exceptions as rate-limit errors', async () => {
    const bad = ev('messageStart', {});
    bad[bad.length - 1] ^= 0xff;
    await expect((async () => {
      for await (const _ of new BedrockEventStreamDecoder().decode(stream([bad]))) void _;
    })()).rejects.toThrow(/CRC/);
    const exc = encodeEventStreamFrame({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, '{"message":"slow"}');
    await expect((async () => {
      for await (const _ of new BedrockEventStreamDecoder().decode(stream([exc]))) void _;
    })()).rejects.toMatchObject({ kind: 'rate_limit' });
  });
});

describe('Vertex service-account auth', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = { client_email: 'svc@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

  it('builds an RS256 JWT-bearer assertion with the cloud-platform scope', () => {
    const now = Date.UTC(2026, 0, 1);
    const jwt = serviceAccountAssertion(sa, { now, audience: 'https://oauth2.googleapis.com/token' });
    const [h, c, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toEqual({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token', iat: now / 1000, exp: now / 1000 + 3600 });
    expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
  });

  it('exchanges the assertion once and caches the access token', async () => {
    const up = await fakeUpstream((call, res) => json(res, 200, { access_token: 'ya29.token', expires_in: 3600 }));
    cleanups.push(up.close);
    const auth = new GoogleServiceAccountAuth();
    const p = spec({ id: 'vertex', apiStyle: 'vertex' });
    const key = { id: 'k', providerId: 'vertex', label: 'k', secret: JSON.stringify(sa), fields: {} };
    for (let i = 0; i < 3; i++) {
      const req: HttpRequest = { url: 'https://x', method: 'POST', headers: {} };
      await auth.apply(req, { provider: p, key, options: { tokenUrl: `${up.url}/token` }, fetch, now: Date.now() });
      expect(req.headers.authorization).toBe('Bearer ya29.token');
    }
    expect(up.calls).toHaveLength(1);
    const form = new URLSearchParams(up.calls[0].raw.toString());
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('assertion')?.split('.')).toHaveLength(3);
  });
});

describe('watsonx IAM token exchange', () => {
  it('exchanges the API key, caches until near expiry, then refreshes', async () => {
    let n = 0;
    const up = await fakeUpstream((call, res) => json(res, 200, { access_token: `iam-${++n}`, expiration: Math.floor(Date.now() / 1000) + 3600 }));
    cleanups.push(up.close);
    const auth = new IamTokenExchangeAuth();
    const p = spec({ id: 'wx', apiStyle: 'watsonx' });
    const key = { id: 'k', providerId: 'wx', label: 'k', secret: 'ibm-api-key-value', fields: {} };
    const apply = async (now: number) => {
      const req: HttpRequest = { url: 'https://x', method: 'POST', headers: {} };
      await auth.apply(req, { provider: p, key, options: { tokenUrl: `${up.url}/identity/token` }, fetch, now });
      return req.headers.authorization;
    };
    const t0 = Date.now();
    expect(await Promise.all([apply(t0), apply(t0), apply(t0)])).toEqual(['Bearer iam-1', 'Bearer iam-1', 'Bearer iam-1']);
    expect(await apply(t0 + 30 * 60_000)).toBe('Bearer iam-1');
    expect(await apply(t0 + 59.5 * 60_000)).toBe('Bearer iam-2');
    expect(up.calls).toHaveLength(2);
    const form = new URLSearchParams(up.calls[0].raw.toString());
    expect(form.get('grant_type')).toBe('urn:ibm:params:oauth:grant-type:apikey');
    expect(form.get('apikey')).toBe('ibm-api-key-value');
  });
});

describe('error classification', () => {
  const c = new HttpStatusClassifier();
  it('402 and credit-depletion bodies are quota, not client errors', () => {
    expect(c.classify(402, { error: { code: 402, message: 'Your prepayment credits are depleted.' } })).toBe('quota');
    expect(c.classify(429, { error: { message: 'Your prepayment credits are depleted. Please go to AI Studio.', status: 'RESOURCE_EXHAUSTED' } })).toBe('quota');
    expect(c.classify(400, { error: { message: 'Insufficient credits to run this request' } })).toBe('quota');
    expect(c.classify(429, { error: { type: 'insufficient_quota', message: 'You exceeded your current quota' } })).toBe('quota');
  });
  it('ordinary errors keep their status kind', () => {
    expect(c.classify(429, { error: { message: 'Rate limit reached, slow down' } })).toBe('rate_limit');
    expect(c.classify(400, { error: { message: 'messages must not be empty' } })).toBe('client');
    expect(c.classify(404, { error: { message: 'The API deployment for this resource does not exist.' } })).toBe('not_supported');
    expect(c.classify(500, 'credits depleted')).toBe('server');
  });
});
