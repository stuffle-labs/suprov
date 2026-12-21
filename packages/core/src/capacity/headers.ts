import { parseResetInstant, parseRetryAfterMs } from '../util/time.js';

export type Metric = 'requests' | 'tokens' | 'input-tokens' | 'output-tokens';
export type WindowKind = 'second' | 'minute' | 'hour' | 'day' | 'month' | 'unknown';

/** One provider-reported rate-limit window. */
export interface ReportedWindow {
  metric: Metric;
  window: WindowKind;
  limit?: number;
  remaining?: number;
  resetAt?: number;
}

export interface HeaderSnapshot {
  windows: ReportedWindow[];
  retryAfterMs?: number;
}

type HeaderLike = Headers | Record<string, string | string[] | undefined>;

function toMap(h: HeaderLike): Map<string, string> {
  const m = new Map<string, string>();
  if (h instanceof Headers) h.forEach((v, k) => m.set(k.toLowerCase(), v));
  else for (const [k, v] of Object.entries(h)) if (v !== undefined) m.set(k.toLowerCase(), Array.isArray(v) ? v[0] : v);
  return m;
}

const WINDOW_ALIASES: Record<string, WindowKind> = {
  s: 'second', sec: 'second', second: 'second',
  m: 'minute', min: 'minute', minute: 'minute',
  h: 'hour', hr: 'hour', hour: 'hour',
  d: 'day', day: 'day', daily: 'day',
  month: 'month', monthly: 'month',
};

const METRIC_ALIASES: Record<string, Metric> = {
  requests: 'requests', request: 'requests', req: 'requests', reqs: 'requests',
  tokens: 'tokens', token: 'tokens',
  'input-tokens': 'input-tokens', 'output-tokens': 'output-tokens',
};

function num(v: string | undefined): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v.split(',')[0].trim());
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Harvests rate-limit state from response headers. Understands:
 *  - OpenAI/Groq/Together/Fireworks style:  x-ratelimit-{limit,remaining,reset}-{requests,tokens}
 *  - Cerebras/SambaNova/Mistral suffixes:    x-ratelimit-remaining-requests-day, -tokens-minute, -req-minute
 *  - Anthropic:                              anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}
 *  - Generic / OpenRouter:                   x-ratelimit-{limit,remaining,reset} (requests)
 *  - IETF draft:                             ratelimit-{limit,remaining,reset}
 *  - Cohere trial:                           x-trial-endpoint-call-{limit,remaining} (monthly calls)
 *  - ModelScope:                             modelscope-ratelimit-{requests,model-requests}-{limit,remaining}
 *  - retry-after (seconds or date), retry-after-ms, x-ratelimit-reset-after
 */
export function harvestHeaders(headers: HeaderLike, now: number): HeaderSnapshot {
  const h = toMap(headers);
  const acc = new Map<string, ReportedWindow>();
  const get = (metric: Metric, window: WindowKind) => {
    const k = `${metric}:${window}`;
    let w = acc.get(k);
    if (!w) acc.set(k, (w = { metric, window }));
    return w;
  };
  const assign = (w: ReportedWindow, field: string, value: string) => {
    if (field === 'limit') w.limit = num(value);
    else if (field === 'remaining') w.remaining = num(value);
    else if (field === 'reset') w.resetAt = parseResetInstant(value, now);
  };

  for (const [name, value] of h) {
    let m: RegExpExecArray | null;
    // x-ratelimit-<field>-<metric>[-<window>]
    if ((m = /^x-ratelimit-(limit|remaining|reset)-(requests?|reqs?|tokens?|input-tokens|output-tokens)(?:-(s|sec|second|m|min|minute|h|hr|hour|d|day|daily|month|monthly))?$/.exec(name))) {
      const metric = METRIC_ALIASES[m[2]];
      const window = m[3] ? WINDOW_ALIASES[m[3]] : 'unknown';
      assign(get(metric, window), m[1], value);
      continue;
    }
    // x-ratelimit-<metric>-<field>[-<window>]  (some gateways invert the order)
    if ((m = /^x-ratelimit-(requests?|tokens?)-(limit|remaining|reset)(?:-(minute|hour|day|month))?$/.exec(name))) {
      assign(get(METRIC_ALIASES[m[1]], m[3] ? WINDOW_ALIASES[m[3]] : 'unknown'), m[2], value);
      continue;
    }
    // anthropic-ratelimit-<metric>-<field>
    if ((m = /^anthropic-ratelimit-(requests|tokens|input-tokens|output-tokens)-(limit|remaining|reset)$/.exec(name))) {
      assign(get(METRIC_ALIASES[m[1]], 'minute'), m[2], value);
      continue;
    }
    // x-ratelimit-<field> | ratelimit-<field>  (requests, unknown window)
    if ((m = /^(?:x-)?ratelimit-(limit|remaining|reset)$/.exec(name))) {
      assign(get('requests', 'unknown'), m[1], value);
      continue;
    }
    if ((m = /^x-trial-endpoint-call-(limit|remaining)$/.exec(name))) {
      assign(get('requests', 'month'), m[1], value);
      continue;
    }
    if ((m = /^modelscope-ratelimit-(model-)?requests-(limit|remaining)$/.exec(name))) {
      assign(get('requests', 'day'), m[2], value);
      continue;
    }
  }

  let retryAfterMs: number | undefined;
  const ra = h.get('retry-after-ms');
  if (ra && Number.isFinite(Number(ra))) retryAfterMs = Number(ra);
  else retryAfterMs = parseRetryAfterMs(h.get('retry-after'), now);
  if (retryAfterMs === undefined) {
    const after = h.get('x-ratelimit-reset-after');
    if (after && Number.isFinite(Number(after))) retryAfterMs = Number(after) * 1000;
  }

  const windows = [...acc.values()].filter((w) => w.limit !== undefined || w.remaining !== undefined);
  // Infer unknown windows from the reset distance: ≤ 2 min → minute, ≥ 2 h → day.
  for (const w of windows) {
    if (w.window !== 'unknown' || w.resetAt === undefined) continue;
    const d = w.resetAt - now;
    if (d <= 120_000) w.window = 'minute';
    else if (d >= 2 * 3_600_000) w.window = 'day';
  }
  return { windows, retryAfterMs };
}
