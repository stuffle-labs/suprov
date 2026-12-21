import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import type { Gateway } from '../gateway.js';
import { adminRoutes } from './admin.js';
import { authenticate, bodyLimit, cors, hostGuard, openaiError, rateLimit } from './middleware.js';
import { v1Routes } from './v1.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

/** Paths owned by the API; the static UI never shadows them. */
export const RESERVED_PREFIXES = ['/v1', '/admin', '/healthz', '/auth-config', '/artifacts'];

function isReserved(path: string): boolean {
  return RESERVED_PREFIXES.some((p) => path === p || path.startsWith(p + '/'));
}

export function createApp(gw: Gateway): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('x-content-type-options', 'nosniff');
    c.res.headers.set('referrer-policy', 'no-referrer');
    if (!c.res.headers.has('x-frame-options')) c.res.headers.set('x-frame-options', 'DENY');
  });
  app.use('*', hostGuard(gw));
  app.use('*', cors(gw));

  app.get('/auth-config', (c) => c.json(gw.edition.uiAuth?.() ?? { mode: 'token' }, 200, { 'cache-control': 'no-cache' }));
  app.get('/healthz', (c) => c.json({ ok: true, edition: gw.edition.name, providers: gw.getProviders().size, keys: gw.allKeys().length }));

  // Signed, expiring artifact URLs (generated images, workflow outputs). The signature is the credential.
  app.get('/artifacts/:id', (c) => {
    const a = gw.artifacts.get(c.req.param('id'), Number(c.req.query('exp')), c.req.query('sig') ?? '');
    if (!a) return openaiError(c, 404, 'artifact not found or expired', 'invalid_request_error', 'not_found');
    return c.body(a.data as Uint8Array<ArrayBuffer>, 200, { 'content-type': a.mime, 'cache-control': 'private, max-age=300', 'content-disposition': `inline; filename="${a.filename.replace(/[^\w.-]/g, '_')}"` });
  });

  app.use('/v1/*', authenticate(gw, 'v1'), rateLimit(gw), bodyLimit(gw));
  app.route('/v1', v1Routes(gw));

  app.use('/admin/api/*', authenticate(gw, 'admin'), bodyLimit(gw));
  gw.edition.adminOverrides?.(app, gw);
  app.route('/admin/api', adminRoutes(gw));
  gw.edition.extraRoutes?.(app, gw);

  const uiDir = gw.config.uiDir ? resolve(gw.config.uiDir) : undefined;
  app.get('*', async (c) => {
    const path = decodeURIComponent(new URL(c.req.url).pathname);
    if (isReserved(path)) return openaiError(c, 404, `no route for ${path}`, 'invalid_request_error', 'not_found');
    if (!uiDir || !existsSync(uiDir)) {
      return c.text('suprov is running. OpenAI-compatible API at /v1, admin API at /admin/api. No UI directory configured.\n');
    }
    const rel = normalize(path).replace(/^([/\\])+/, '');
    let file = resolve(join(uiDir, rel));
    if (file !== uiDir && !file.startsWith(uiDir + sep)) return c.text('forbidden', 403);
    if (!existsSync(file) || statSync(file).isDirectory()) {
      const idx = join(file, 'index.html');
      file = existsSync(idx) ? idx : join(uiDir, 'index.html'); // SPA fallback
    }
    if (!existsSync(file)) return c.text('not found', 404);
    const body = await readFile(file);
    return c.body(body, 200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': file.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600' });
  });

  app.all('*', (c) => openaiError(c, 404, 'not found', 'invalid_request_error', 'not_found'));
  return app;
}
