import { describe, expect, it } from 'vitest';
import {
  acceptable,
  ArtifactStore,
  buildOperation,
  CharsPerTokenTokenizer,
  checkUrl,
  defaultTokenCounters,
  isPrivateAddress,
  modelTags,
  PricingEngine,
  ModelSpec,
  UrlSigner,
  type Tokenizer,
} from '../src/index.js';
import { PNG, spec, WAV } from './helpers.js';

const model = (over: Record<string, unknown> = {}) => ModelSpec.parse({ id: 'm', ...over });

describe('pricing strategies (selected by pricing unit)', () => {
  const pricing = new PricingEngine();
  const paid = spec({ id: 'paid', freeTier: 'none' });

  it('per-token in/out', () => {
    expect(pricing.quote(paid, model({ pricing: { inputPerM: 1, outputPerM: 2 } }), { inputTokens: 1_000_000, outputTokens: 500_000 })).toMatchObject({ usd: 2, unit: 'token' });
  });
  it('per-image scales with resolution above 1 MP', () => {
    const m = model({ pricing: { unit: 'image', perImage: 0.04 } });
    expect(pricing.quote(paid, m, { inputTokens: 0, outputTokens: 0, images: 2, megapixels: 1 }).usd).toBeCloseTo(0.08);
    expect(pricing.quote(paid, m, { inputTokens: 0, outputTokens: 0, images: 1, megapixels: 4 }).usd).toBeCloseTo(0.16);
  });
  it('per-second, per-character, per-request and credits (unit implied by fields)', () => {
    expect(pricing.quote(paid, model({ pricing: { perSecond: 0.001 } }), { inputTokens: 0, outputTokens: 0, seconds: 60 }).usd).toBeCloseTo(0.06);
    expect(pricing.quote(paid, model({ pricing: { perMChars: 15 } }), { inputTokens: 0, outputTokens: 0, characters: 1000 }).usd).toBeCloseTo(0.015);
    expect(pricing.quote(paid, model({ pricing: { perRequest: 0.01 } }), { inputTokens: 0, outputTokens: 0, requests: 3 }).usd).toBeCloseTo(0.03);
    expect(pricing.quote(paid, model({ pricing: { creditsPerRequest: 3, usdPerCredit: 0.01 } }), { inputTokens: 0, outputTokens: 0, requests: 1 }).usd).toBeCloseTo(0.03);
  });
  it('free models cost zero but report the known list price as saved', () => {
    const q = pricing.quote(spec({ id: 'f', freeTier: 'daily' }), model({ free: true, pricing: { inputPerM: 2.5, outputPerM: 10 } }), { inputTokens: 1_000_000, outputTokens: 0 });
    expect(q).toMatchObject({ usd: 0, unit: 'free', priced: true });
    expect(q.referenceUsd).toBeCloseTo(2.5);
  });
  it('a listed price above zero makes a model paid even on a free-tier provider', () => {
    const q = pricing.quote(spec({ id: 'f', freeTier: 'daily' }), model({ pricing: { inputPerM: 2.5, outputPerM: 10 } }), { inputTokens: 1_000_000, outputTokens: 0 });
    expect(q).toMatchObject({ usd: 2.5, unit: 'token', priced: true });
  });
  it('never guesses a price: unknown prices report zero and priced=false', () => {
    expect(pricing.quote(paid, model({ qualityTier: 3 }), { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toEqual({ usd: 0, referenceUsd: 0, unit: 'token', priced: false });
    expect(pricing.quote(spec({ id: 'f', freeTier: 'daily' }), model(), { inputTokens: 1_000_000, outputTokens: 0, embedding: true })).toMatchObject({ referenceUsd: 0, priced: true });
  });
});

describe('token counters (per operation kind)', () => {
  const counters = defaultTokenCounters();
  it('chat: chars/4 default tokenizer, images and requested output', () => {
    const op = buildOperation('chat', { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(40) }, { type: 'image_url', image_url: { url: 'data:' } }] }] });
    expect(counters.get('chat')!.predict(op)).toMatchObject({ inputTokens: 1 + 10 + 765, outputTokens: 100 });
  });
  it('the tokenizer is pluggable', () => {
    const words: Tokenizer = { id: 'words', count: (t) => t.split(/\s+/).filter(Boolean).length };
    const op = buildOperation('chat', { model: 'auto', messages: [{ role: 'user', content: 'one two three' }] });
    expect(defaultTokenCounters(words).get('chat')!.predict(op).inputTokens).toBe(4);
    expect(new CharsPerTokenTokenizer(2).count('abcd')).toBe(2);
  });
  it('images count images × resolution; audio counts seconds; speech counts characters', () => {
    expect(counters.get('image-generation')!.predict(buildOperation('image-generation', { model: 'auto:image', prompt: 'cat', n: 2, size: '2048x1024' }))).toMatchObject({ images: 2, megapixels: 2.097152 });
    const audio = buildOperation('audio-transcription', { model: 'auto:transcribe', file: { field: 'file', expect: 'audio', data: WAV } }, { uploads: [{ field: 'file', expect: 'audio', data: WAV }] });
    expect(counters.get('audio-transcription')!.predict(audio).seconds).toBe(3);
    expect(counters.get('speech')!.predict(buildOperation('speech', { model: 'auto:tts', input: 'hello world' })).characters).toBe(11);
  });
});

describe('security primitives', () => {
  it('sniffs uploads by magic bytes, ignoring declared types', () => {
    expect(acceptable('image', PNG)).toBe('image/png');
    expect(acceptable('audio', WAV)).toBe('audio/wav');
    expect(acceptable('image', WAV)).toBeUndefined();
    expect(acceptable('image', new TextEncoder().encode('<svg onload=alert(1)>'))).toBeUndefined();
  });

  it('flags private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.20', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it('sees through IPv4 embedded in IPv6 (mapped, compatible, NAT64, 6to4)', async () => {
    for (const ip of ['::ffff:a9fe:a9fe', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '::169.254.169.254', '::a00:1', '::ffff:0:7f00:1', '2002:a9fe:a9fe::1', '2001:0:4136:e378::1', 'not-an-ip']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['::ffff:808:808', '64:ff9b::808:808', '2002:808:808::1']) expect(isPrivateAddress(ip), ip).toBe(false);
    const none = async () => [] as string[];
    for (const u of ['http://[::ffff:169.254.169.254]/latest/meta-data', 'http://[::ffff:7f00:1]:8080/', 'http://[64:ff9b::a9fe:a9fe]/']) expect((await checkUrl(u, none)).ok, u).toBe(false);
  });

  it('checkUrl refuses non-http schemes, credentials and hosts resolving to private ranges', async () => {
    const resolve = async (h: string) => (h === 'evil.example' ? ['169.254.169.254'] : ['93.184.216.34']);
    expect((await checkUrl('file:///etc/passwd', resolve)).ok).toBe(false);
    expect((await checkUrl('http://user:pw@example.com/a.png', resolve)).ok).toBe(false);
    expect((await checkUrl('http://localhost:8188/view', resolve)).ok).toBe(false);
    expect((await checkUrl('http://evil.example/a.png', resolve)).reason).toMatch(/private/);
    expect((await checkUrl('https://example.com/a.png', resolve)).ok).toBe(true);
  });

  it('artifact URLs are HMAC-signed and expire', () => {
    let now = Date.UTC(2026, 0, 1);
    const store = new ArtifactStore(new UrlSigner(), { ttlMs: 60_000, clock: () => now });
    const url = new URL(store.publish({ filename: 'a.png', mime: 'image/png', kind: 'image', data: PNG }, 'http://127.0.0.1:8787'));
    const id = url.pathname.split('/').pop()!;
    const exp = Number(url.searchParams.get('exp'));
    const sig = url.searchParams.get('sig')!;
    expect(store.get(id, exp, sig)?.mime).toBe('image/png');
    expect(store.get(id, exp, sig.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')))).toBeUndefined();
    expect(store.get(id, exp + 1000, sig)).toBeUndefined();
    now += 61_000;
    expect(store.get(id, exp, sig)).toBeUndefined();
  });
});

describe('capability tags', () => {
  it('are derived from legacy capabilities when absent, plus provider traits', () => {
    expect(modelTags(model({ capabilities: { chat: true, tools: true, vision: true } }), spec({ id: 'x', freeTier: 'daily' }))).toEqual(expect.arrayContaining(['text-in', 'text-out', 'tools', 'vision', 'image-in', 'free', 'private']));
    expect(modelTags(model({ capabilities: { embeddings: true } }))).toEqual(['embedding-out', 'text-in']);
  });
  it('declared tags win over capabilities; local providers are local + private', () => {
    const local = spec({ id: 'box', freeTier: 'self-host', auth: { type: 'none' } });
    expect(modelTags(model({ tags: ['text-in', 'image-out'] }), local)).toEqual(['free', 'image-out', 'local', 'private', 'text-in']);
  });
  it('rejects tags outside the controlled vocabulary', () => {
    expect(() => model({ tags: ['telepathy'] })).toThrow();
  });
});
