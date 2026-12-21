import { describe, expect, it } from 'vitest';
import { harvestHeaders, parseDurationMs, parseGoogleQuotaError, parseResetInstant } from '../src/index.js';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const find = (s: ReturnType<typeof harvestHeaders>, metric: string, window: string) => s.windows.find((w) => w.metric === metric && w.window === window);

describe('duration parsing', () => {
  it.each([
    ['6m0s', 360_000],
    ['1m30.5s', 90_500],
    ['250ms', 250],
    ['2h', 7_200_000],
    ['30', 30_000],
    ['17.9s', 17_900],
  ])('%s → %d ms', (v, ms) => expect(parseDurationMs(v)).toBe(ms));

  it('rejects garbage', () => expect(parseDurationMs('soon')).toBeUndefined());

  it('reset instants accept epoch seconds, epoch ms, ISO and durations', () => {
    expect(parseResetInstant('1768478460', NOW)).toBe(1768478460_000);
    expect(parseResetInstant('1768478460000', NOW)).toBe(1768478460000);
    expect(parseResetInstant('2026-01-15T12:01:00Z', NOW)).toBe(NOW + 60_000);
    expect(parseResetInstant('20s', NOW)).toBe(NOW + 20_000);
  });
});

describe('header harvesting', () => {
  it('OpenAI/Groq style', () => {
    const s = harvestHeaders(
      {
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '998',
        'x-ratelimit-reset-requests': '2m59.56s',
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '7500',
        'x-ratelimit-reset-tokens': '3.75s',
        'retry-after': '4',
      },
      NOW,
    );
    const req = find(s, 'requests', 'unknown')!;
    expect(req).toMatchObject({ limit: 1000, remaining: 998, resetAt: NOW + 179_560 });
    expect(find(s, 'tokens', 'minute')).toMatchObject({ limit: 8000, remaining: 7500, resetAt: NOW + 3750 });
    expect(s.retryAfterMs).toBe(4000);
  });

  it('Cerebras/SambaNova suffixed windows', () => {
    const s = harvestHeaders(
      {
        'x-ratelimit-limit-requests-day': '14400',
        'x-ratelimit-remaining-requests-day': '14000',
        'x-ratelimit-reset-requests-day': '33011.4',
        'x-ratelimit-limit-tokens-minute': '60000',
        'x-ratelimit-remaining-tokens-minute': '59000',
      },
      NOW,
    );
    expect(find(s, 'requests', 'day')).toMatchObject({ limit: 14400, remaining: 14000 });
    expect(find(s, 'tokens', 'minute')).toMatchObject({ limit: 60000, remaining: 59000 });
  });

  it('Mistral -req-minute variant', () => {
    const s = harvestHeaders({ 'x-ratelimit-limit-req-minute': '60', 'x-ratelimit-remaining-req-minute': '59' }, NOW);
    expect(find(s, 'requests', 'minute')).toMatchObject({ limit: 60, remaining: 59 });
  });

  it('Anthropic headers with ISO resets', () => {
    const s = harvestHeaders(
      {
        'anthropic-ratelimit-requests-limit': '50',
        'anthropic-ratelimit-requests-remaining': '49',
        'anthropic-ratelimit-requests-reset': '2026-01-15T12:00:30Z',
        'anthropic-ratelimit-input-tokens-remaining': '39000',
        'anthropic-ratelimit-output-tokens-remaining': '7900',
      },
      NOW,
    );
    expect(find(s, 'requests', 'minute')).toMatchObject({ limit: 50, remaining: 49, resetAt: NOW + 30_000 });
    expect(find(s, 'input-tokens', 'minute')?.remaining).toBe(39000);
    expect(find(s, 'output-tokens', 'minute')?.remaining).toBe(7900);
  });

  it('generic OpenRouter-style headers with epoch-ms reset infer the window', () => {
    const s = harvestHeaders({ 'X-RateLimit-Limit': '50', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(NOW + 5 * 3_600_000) }, NOW);
    expect(find(s, 'requests', 'day')).toMatchObject({ limit: 50, remaining: 0, resetAt: NOW + 5 * 3_600_000 });
  });

  it('Cohere trial monthly calls and ModelScope daily', () => {
    expect(find(harvestHeaders({ 'x-trial-endpoint-call-limit': '1000', 'x-trial-endpoint-call-remaining': '990' }, NOW), 'requests', 'month')).toMatchObject({ limit: 1000, remaining: 990 });
    expect(find(harvestHeaders({ 'modelscope-ratelimit-requests-remaining': '1999' }, NOW), 'requests', 'day')?.remaining).toBe(1999);
  });

  it('retry-after as HTTP date and retry-after-ms', () => {
    expect(harvestHeaders({ 'retry-after': new Date(NOW + 10_000).toUTCString() }, NOW).retryAfterMs).toBe(10_000);
    expect(harvestHeaders({ 'retry-after-ms': '1500', 'retry-after': '9' }, NOW).retryAfterMs).toBe(1500);
  });

  it('works with a Headers instance', () => {
    const h = new Headers({ 'x-ratelimit-remaining-requests': '3', 'x-ratelimit-limit-requests': '30' });
    expect(harvestHeaders(h, NOW).windows[0]).toMatchObject({ remaining: 3, limit: 30 });
  });

  it('Gemini RetryInfo / QuotaFailure parsing', () => {
    const body = {
      error: {
        code: 429,
        message: 'quota exceeded',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' },
        ],
      },
    };
    expect(parseGoogleQuotaError(429, body)).toMatchObject({ retryAfterMs: 37_000, window: 'day' });
    expect(parseGoogleQuotaError(429, [{ error: { details: [{ '@type': 'x.RetryInfo', retryDelay: '5s' }] } }])).toMatchObject({ retryAfterMs: 5000, window: 'minute' });
    expect(parseGoogleQuotaError(500, body)).toBeUndefined();
  });
});
