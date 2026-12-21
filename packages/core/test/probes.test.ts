import { afterEach, describe, expect, it } from 'vitest';
import { builtinProvidersDir, describeModel, getProbeParser, isFreeModel, loadCatalogue } from '../src/index.js';
import { completion, fakeUpstream, json, LISTING_PATH, listingBody, makeGateway, spec } from './helpers.js';

const NOW = Date.UTC(2026, 11, 20, 10, 30);
const parse = (id: string, body: unknown) => getProbeParser(id)!(body, NOW);

describe('credit probe parsers (documented response fixtures)', () => {
  it('openrouter-key: per-key cap, budget reset and the free-model daily counter', () => {
    const body = {
      data: {
        limit: 500,
        limit_reset: 'weekly',
        limit_remaining: 406.54,
        usage: 420.0,
        usage_daily: 93.4,
        is_free_tier: false,
        effective_budget: { scope: 'key_limit', limit_usd: 500, spend_usd: 93.4, remaining_usd: 406.54, reset_interval: 'weekly', resets_at: '2026-12-21T00:00:00.000Z' },
        free_model_daily_requests: { used: 1004, limit: 1000, remaining: 0 },
      },
    };
    const s = parse('openrouter-key', body);
    expect(s).toMatchObject({ remainingCredits: 406.54, limitCredits: 500, remainingRequests: 0, limitRequests: 1000, currency: 'USD', isFreeTier: false, limitOverrides: { rpd: 1000 } });
    expect(s.resetAt).toBe(Date.UTC(2026, 11, 21)); // free requests exhausted: back at 00:00 UTC
    expect(parse('openrouter-key', { data: { limit: null, limit_remaining: null, is_free_tier: true } })).toMatchObject({ remainingCredits: undefined, limitOverrides: { rpd: 50 } });
  });

  it('deepseek-balance', () => {
    const body = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }, { currency: 'USD', total_balance: '4.20', granted_balance: '0', topped_up_balance: '4.20' }] };
    expect(parse('deepseek-balance', body)).toMatchObject({ remainingCredits: 4.2, currency: 'USD' });
    expect(parse('deepseek-balance', { is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0.00' }] }).remainingCredits).toBe(0);
  });

  it('fal-billing', () => {
    expect(parse('fal-billing', { username: 'my-team', credits: { current_balance: 24.5, currency: 'USD' } })).toMatchObject({ remainingCredits: 24.5, currency: 'USD' });
  });

  it('zenmux-payg-balance', () => {
    expect(parse('zenmux-payg-balance', { success: true, data: { currency: 'usd', total_credits: 482.74, top_up_credits: 35.0, bonus_credits: 447.74 } })).toMatchObject({ remainingCredits: 482.74, currency: 'USD' });
  });

  it('deepgram-balances sums balances of one unit', () => {
    const body = { balances: [{ balance_id: 'b1', amount: 150.25, units: 'usd', purchase_order_id: 'po' }, { balance_id: 'b2', amount: 50, units: 'usd' }] };
    expect(parse('deepgram-balances', body)).toMatchObject({ remainingCredits: 200.25, currency: 'USD' });
    expect(parse('deepgram-balances', { balances: [] }).remainingCredits).toBeUndefined();
  });

  it('deepinfra-me: a negative stripe balance is prepaid credit, minus usage since the last invoice', () => {
    expect(parse('deepinfra-me', { checklist: { stripe_balance: -10, recent: 1.255 } }).remainingCredits).toBe(8.75);
  });

  it('hyperbolic-credits (cents) and hf-whoami (plan, period end)', () => {
    expect(parse('hyperbolic-credits', { credits: 1234 })).toMatchObject({ remainingCredits: 12.34, currency: 'USD' });
    expect(parse('hf-whoami', { name: 'me', isPro: true, periodEnd: Math.floor(NOW / 1000) + 3600 })).toMatchObject({ isFreeTier: false, resetAt: NOW + 3_600_000 });
  });

  it('every catalogue credits-api probe names a registered parser', () => {
    const { providers } = loadCatalogue({ dirs: [builtinProvidersDir()] });
    for (const p of providers.values()) if (p.probe.type === 'credits-api') expect(getProbeParser(p.probe.parser), p.id).toBeDefined();
    expect(providers.get('groq')?.probe).toMatchObject({ type: 'chat' });
    expect(providers.get('deepgram')?.probe.lookup?.field).toBe('projectId');
    const zen = providers.get('zenmux')!;
    expect(isFreeModel(zen, describeModel(zen, 'z-ai/glm-4.7-flash-free'))).toBe(true);
    expect(isFreeModel(zen, describeModel(zen, 'google/gemini-helium'))).toBe(false);
  });
});

describe('background probes', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('a chat micro-probe reads completion-only rate-limit headers and a 429 reset suspends the key until it', async () => {
    let limited = false;
    const up = await fakeUpstream((call, res) => {
      if (LISTING_PATH.test(call.path)) return json(res, 200, listingBody(['llama-3.1-8b-instant', 'big-70b']));
      if (limited) return json(res, 429, { error: { message: 'rate limit' } }, { 'retry-after': '120' });
      return json(res, 200, completion('x', call.body.model), { 'x-ratelimit-limit-requests': '14400', 'x-ratelimit-remaining-requests': '14000', 'x-ratelimit-reset-requests': '2m59.56s' });
    });
    cleanups.push(up.close);
    const p = spec({ id: 'groqish', baseUrl: `${up.url}/v1`, probe: { type: 'chat', model: '*8b-instant*' } });
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'groqish', secret: 'sk-test-groqish-000000000', validate: true });
    const key = t.gw.allKeys()[0];
    await t.gw.probe({ provider: t.gw.getProvider('groqish')!, key });
    const chat = up.calls.find((c) => c.path.endsWith('/chat/completions'))!;
    expect(chat.body).toMatchObject({ model: 'llama-3.1-8b-instant', max_tokens: 1 });
    expect(t.gw.capacity.keyHeadroom(t.gw.getProvider('groqish')!, key).confidence).toBe('reported');

    limited = true;
    await expect(t.gw.probe({ provider: t.gw.getProvider('groqish')!, key })).rejects.toThrow();
    const st = t.gw.availability.get('groqish', key.id);
    expect(st).toMatchObject({ state: 'rate-limited', source: 'probe', lastProbeOk: false });
    expect(st.until! - Date.now()).toBeGreaterThan(100_000);
  });

  it('a credits probe reporting zero marks the key suspended; a refill restores it', async () => {
    let balance = 0;
    const up = await fakeUpstream((call, res) => {
      if (call.path.endsWith('/projects')) return json(res, 200, { projects: [{ project_id: 'proj-9', name: 'p' }] });
      if (call.path.endsWith('/projects/proj-9/balances')) return json(res, 200, { balances: [{ balance_id: 'b', amount: balance, units: 'usd' }] });
      if (LISTING_PATH.test(call.path)) return json(res, 200, listingBody(['m']));
      json(res, 404, {});
    });
    cleanups.push(up.close);
    const p = spec({ id: 'dg', baseUrl: `${up.url}/v1`, probe: { type: 'credits-api', endpoint: `${up.url}/v1/projects/{projectId}/balances`, parser: 'deepgram-balances', lookup: { field: 'projectId', endpoint: `${up.url}/v1/projects`, path: 'projects.0.project_id' } } });
    const t = await makeGateway({ providers: [p] });
    cleanups.push(t.cleanup);
    await t.gw.addKey({ providerId: 'dg', secret: 'dg-test-secret-0000000', validate: false });
    const key = t.gw.allKeys()[0];
    await t.gw.probe({ provider: p, key });
    expect(t.gw.availability.get('dg', key.id)).toMatchObject({ state: 'suspended-unknown', source: 'credits-api' });
    balance = 25;
    await t.gw.probe({ provider: p, key });
    expect(t.gw.availability.get('dg', key.id)).toMatchObject({ state: 'available' });
    expect(t.gw.capacity.keyHeadroom(p, key).remainingCredits).toBe(25);
    expect(up.calls.filter((c) => c.path.endsWith('/projects'))).toHaveLength(1); // project id looked up once
  });
});
