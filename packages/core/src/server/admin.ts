import { Hono } from 'hono';
import { ModelGateRule } from '../dispatch/protocol/model-gate.js';
import { z } from 'zod';
import { RoutingPolicy } from '../config.js';
import { GatewayError, type Gateway } from '../gateway.js';
import { openaiError } from './middleware.js';

const AddKey = z.object({
  providerId: z.string().min(1),
  label: z.string().max(80).optional(),
  secret: z.string().min(1).max(8192).optional(),
  fields: z.record(z.string(), z.string().max(512)).optional(),
  baseUrl: z.string().url().optional(),
  validate: z.boolean().optional(),
});

const ProviderPatch = z
  .object({ enabled: z.boolean().optional(), priority: z.number().int().min(-10).max(10).optional(), modelGate: ModelGateRule.nullable().optional() })
  .strict();

const PERIODS: Record<string, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000, all: Number.MAX_SAFE_INTEGER };
const BUCKETS: Record<string, number> = { day: 3_600_000, week: 6 * 3_600_000, month: 86_400_000, all: 86_400_000 };

export function adminRoutes(gw: Gateway): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof GatewayError) return openaiError(c, err.status, err.message);
    gw.logger.error('admin error', { error: err });
    return openaiError(c, 500, 'internal error', 'api_error');
  });

  app.get('/info', (c) =>
    c.json({
      edition: gw.edition.name,
      version: process.env.SUPROV_VERSION ?? '0.1.0',
      baseUrl: `http://${gw.config.host}:${gw.config.port}/v1`,
      providers: gw.getProviders().size,
      keys: gw.allKeys().length,
      localRuntimes: gw.localRuntimes,
      catalogueIssues: gw.catalogueIssues,
    }),
  );

  app.get('/providers', (c) => c.json({ providers: gw.providerViews() }));

  /** Key-procurement guides (steps, least privilege, fields); links come from the catalogue only. */
  app.get('/key-guides', (c) => c.json({ guides: gw.keyGuides() }));

  app.get('/providers/:id', (c) => {
    const v = gw.providerViews().find((p) => p.id === c.req.param('id'));
    if (!v) return openaiError(c, 404, 'unknown provider');
    const spec = gw.getProvider(v.id)!;
    const models = new Map(gw.allKeys().filter((k) => k.providerId === v.id).flatMap((k) => gw.router.modelsFor(spec, k)).map((m) => [m.id, m]));
    return c.json({ ...v, models: [...models.values()], notes: spec.notes, probe: spec.probe });
  });

  /** The models a provider's keys offer, for the provider card's model list (capabilities, context, free, price, status). */
  app.get('/providers/:id/models', (c) => {
    const items = gw.offeredModels(c.req.param('id'));
    return items ? c.json({ provider: c.req.param('id'), items }) : openaiError(c, 404, 'unknown provider');
  });

  app.patch('/providers/:id', async (c) => {
    const id = c.req.param('id');
    if (!gw.getProvider(id)) return openaiError(c, 404, 'unknown provider');
    const body = ProviderPatch.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return openaiError(c, 400, body.error.message);
    await gw.setProviderSettings(id, body.data);
    if (body.data.modelGate !== undefined) gw.logger.info('provider model gate changed', { provider: id, gate: body.data.modelGate });
    return c.json(gw.providerViews().find((p) => p.id === id));
  });

  app.get('/keys', async (c) => c.json({ keys: await gw.listKeysMasked() }));

  /** Re-runs live model discovery for one key and returns its discovery status. */
  app.post('/keys/:id/discover', async (c) => c.json(await gw.discoverKey(c.req.param('id'))));

  app.post('/keys', async (c) => {
    const body = AddKey.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return openaiError(c, 400, body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const r = await gw.addKey(body.data);
    return c.json(r, 201);
  });

  app.delete('/keys/:id', async (c) => {
    const ok = await gw.removeKey(c.req.param('id'));
    return ok ? c.json({ deleted: true }) : openaiError(c, 404, 'key not found');
  });

  app.post('/keys/:id/test', async (c) => c.json(await gw.testKey(c.req.param('id'))));

  app.get('/capacity', (c) => c.json({ at: Date.now(), capacity: gw.capacitySnapshot() }));

  app.get('/availability', (c) => c.json(gw.availabilityReport()));

  // Operator override: put a provider key back in routing (e.g. after topping up credits or fixing a key).
  app.post('/availability/:keyId/reset', (c) => {
    const key = gw.allKeys().find((k) => k.id === c.req.param('keyId'));
    if (!key) return openaiError(c, 404, 'key not found');
    gw.availability.observe(key.providerId, key.id, { kind: 'reset', reason: 'reset by operator' });
    gw.capacity.reset(key.providerId, key.id);
    return c.json(gw.availability.get(key.providerId, key.id));
  });

  app.get('/usage', async (c) => {
    const period = c.req.query('period') ?? 'day';
    const span = PERIODS[period] ?? PERIODS.day;
    const since = span === Number.MAX_SAFE_INTEGER ? 0 : Date.now() - span;
    const summary = await gw.store.usageSummary(since);
    const bucketMs = BUCKETS[period] ?? BUCKETS.day;
    const series = gw.store.usageSeries ? await gw.store.usageSeries(since, bucketMs) : undefined;
    return c.json({ period, ...summary, bucketMs, series, router: gw.router.metrics });
  });

  app.get('/routing', (c) => c.json(gw.getPolicy()));

  app.put('/routing', async (c) => {
    const body = RoutingPolicy.partial().safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return openaiError(c, 400, body.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return c.json(await gw.setPolicy(body.data));
  });

  app.post('/discover', async (c) => c.json({ localRuntimes: await gw.discoverLocal() }));

  return app;
}
