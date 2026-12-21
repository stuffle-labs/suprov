import type { Context, MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { bodyLimit as honoBodyLimit } from 'hono/body-limit';
import type { AuthScope } from '../edition/types.js';
import type { Gateway } from '../gateway.js';

export function openaiError(c: Context, status: number, message: string, type = 'invalid_request_error', code?: string, extra?: Record<string, unknown>) {
  return c.json({ error: { message, type, code: code ?? null, ...(extra ?? {}) } }, status as 400);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host.startsWith('127.');
}

/** Exact-origin CORS allowlist: any localhost origin plus configured extension/app origins. */
export function isAllowedOrigin(origin: string, extra: string[]): boolean {
  if (extra.includes(origin)) return true;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname === '::1' ? '[::1]' : u.hostname);
  } catch {
    return false;
  }
}

/** A page served by this server calling back to it (its own dashboard). Never true for another site. */
export function isSameOrigin(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function cors(gw: Gateway): MiddlewareHandler {
  return async (c, next) => {
    const origin = c.req.header('origin');
    if (origin && !gw.config.browserAccess && !isSameOrigin(origin, c.req.header('host'))) {
      return openaiError(c, 403, 'browser requests are not accepted', 'permission_error', 'browser_forbidden');
    }
    const allowed = origin ? isAllowedOrigin(origin, gw.config.corsOrigins) : false;
    if (c.req.method === 'OPTIONS' && origin) {
      if (!allowed) return c.body(null, 403);
      return c.body(null, 204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': c.req.header('access-control-request-headers') ?? 'authorization, content-type, x-suprov-session, x-suprov-require, x-suprov-privacy',
        'access-control-max-age': '600',
        vary: 'Origin',
      });
    }
    await next();
    if (origin && allowed) {
      c.res.headers.set('access-control-allow-origin', origin);
      c.res.headers.set('access-control-expose-headers', 'x-suprov-provider, x-suprov-model, x-suprov-attempts, x-request-id');
      c.res.headers.append('vary', 'Origin');
    }
  };
}

/**
 * DNS-rebinding guard: when bound to loopback, only accept loopback Host headers.
 * Browsers on a rebinding domain would otherwise reach the local API.
 */
export function hostGuard(gw: Gateway): MiddlewareHandler {
  return async (c, next) => {
    if (isLoopbackHost(gw.config.host)) {
      const raw = c.req.header('host') ?? new URL(c.req.url).host;
      const host = raw.replace(/:\d+$/, '');
      if (host && !isLoopbackHost(host)) return openaiError(c, 421, 'host not allowed', 'invalid_request_error', 'bad_host');
    }
    await next();
  };
}

export function authenticate(gw: Gateway, scope: AuthScope): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    const r = await gw.auth.authenticate(c.req.raw, scope);
    if (!r.ok) return openaiError(c, r.status ?? 401, r.message ?? 'unauthorized', 'authentication_error', 'unauthorized');
    c.set('principal', r.principal ?? 'anonymous');
    c.set('claims', r.claims ?? {});
    await next();
  };
}

export function clientId(c: Context): string {
  const p = c.get('principal') as string | undefined;
  let ip = 'unknown';
  try {
    ip = getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    /* non-node runtime (tests via app.request) */
  }
  return `${p ?? 'anon'}@${ip}`;
}

/** Fixed one-minute window limiter per client. */
export function rateLimit(gw: Gateway): MiddlewareHandler {
  const windows = new Map<string, { start: number; count: number }>();
  return async (c, next) => {
    const limit = gw.config.clientRateLimitPerMin;
    if (!limit || c.req.method === 'OPTIONS') return next();
    const id = clientId(c);
    const now = Date.now();
    let w = windows.get(id);
    if (!w || now - w.start >= 60_000) windows.set(id, (w = { start: now, count: 0 }));
    w.count++;
    if (windows.size > 5_000) for (const [k, v] of windows) if (now - v.start >= 60_000) windows.delete(k);
    if (w.count > limit) {
      c.header('retry-after', String(Math.ceil((w.start + 60_000 - now) / 1000)));
      return openaiError(c, 429, 'client rate limit exceeded', 'rate_limit_error', 'client_rate_limited');
    }
    await next();
  };
}

/** Endpoints that accept uploads get the larger per-modality cap from `gate.maxBytes`. */
const UPLOAD_ROUTES: Record<string, string> = { '/v1/images/edits': 'image-edit', '/v1/audio/transcriptions': 'audio-transcription', '/v1/workflows/run': 'workflow' };

/** Rejects bodies over the route's cap (Content-Length or streamed byte count). The gate re-checks per modality. */
export function bodyLimit(gw: Gateway): MiddlewareHandler {
  const limiters = new Map<number, MiddlewareHandler>();
  const limiter = (max: number) => {
    let l = limiters.get(max);
    if (!l) limiters.set(max, (l = honoBodyLimit({ maxSize: max, onError: (c) => openaiError(c, 413, `request body exceeds ${max} bytes`, 'invalid_request_error', 'body_too_large') })));
    return l;
  };
  return (c, next) => {
    const kind = UPLOAD_ROUTES[new URL(c.req.url).pathname];
    const max = (kind && gw.config.gate.maxBytes[kind]) || gw.config.maxBodyBytes;
    return limiter(max)(c, next);
  };
}
