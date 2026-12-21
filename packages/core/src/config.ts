import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { randomToken } from './secrets/crypto.js';

export const ScoringWeights = z.object({
  headroom: z.number().min(0).default(3),
  latency: z.number().min(0).default(1.5),
  errorRate: z.number().min(0).default(2),
  cost: z.number().min(0).default(2),
  priority: z.number().min(0).default(1),
  quality: z.number().min(0).default(1),
  local: z.number().min(0).default(1),
});
export type ScoringWeights = z.infer<typeof ScoringWeights>;

/**
 * Cheap models of a credit-funded provider that free traffic may use (e.g. a flash model on prepaid credits), within a
 * daily budget: at most `maxDailyShare` of the credits the provider reported at the start of the UTC day, and at
 * most `dailyRequests` requests. Without a reported balance only `dailyRequests` applies.
 */
export const FreeUseRule = z
  .object({
    models: z.array(z.string().min(1)).min(1),
    maxDailyShare: z.number().min(0).max(1).default(0.1),
    dailyRequests: z.number().int().min(0).default(500),
  })
  .strict();
export type FreeUseRule = z.infer<typeof FreeUseRule>;

/** Aliases every gateway understands; a saved config adds to or overrides them, never drops them. */
export const BUILTIN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
    'gpt-4o-mini': 'auto:fast',
    'gpt-4.1-mini': 'auto:fast',
    'gpt-3.5-turbo': 'auto:fast',
    'gpt-4o': 'auto',
    'gpt-4.1': 'auto',
    'o3-mini': 'auto:reasoning',
    'o4-mini': 'auto:reasoning',
    'text-embedding-3-small': 'auto:embed',
    'text-embedding-ada-002': 'auto:embed',
    // Cheap, fast free-tier chat (help panels and similar).
    luna: 'auto:free-fast',
    free: 'auto:free',
  });

export const RoutingPolicy = z.object({
  privacy: z.enum(['standard', 'no-train', 'local-only']).default('standard'),
  /** Predicted headroom must be ≥ estimate × safetyMargin. */
  safetyMargin: z.number().min(1).default(1.2),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  /** Attempts for free traffic (free-tier callers, free-only virtual models): free capacity is spread over many providers. */
  freeMaxAttempts: z.number().int().min(1).max(10).default(6),
  /** Operator-flagged cheap models of credit-funded providers usable as free capacity, by provider id. */
  freeUse: z.record(z.string(), FreeUseRule).prefault({}),
  /** Providers paid-tier callers are served by first (e.g. Vertex AI, Azure AI Foundry); others follow. */
  primaryProviders: z.array(z.string()).default([]),
  /** Allow paid/trial providers in `auto`. Free tiers always rank first. */
  allowPaid: z.boolean().default(true),
  /** Refuse paid models for every target, provider-pinned ids included (a cost kill switch). */
  denyPaid: z.boolean().default(false),
  weights: ScoringWeights.prefault({}),
  /** Requested model → virtual class or explicit provider/model. Built-ins (BUILTIN_ALIASES) always apply underneath. */
  aliases: z.record(z.string(), z.string()).transform((user) => ({ ...BUILTIN_ALIASES, ...user })).prefault({}),
  sessionAffinityTtlSec: z.number().int().min(0).default(1800),
  /** A (provider, key, model) answering 404 (model/deployment not found) leaves routing for this long (0 disables); success or rediscovery clears it. */
  notFoundCooldownSec: z.number().int().min(0).default(1800),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicy>;
/** Partial policy as stored/edited (every field optional, weights partial). */
export type RoutingPolicyPatch = z.input<typeof RoutingPolicy>;

export const SuprovConfig = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(8787),
  /** Require `Authorization: Bearer <accessToken>` on /v1 and /admin. */
  requireToken: z.boolean().default(true),
  accessToken: z.string().optional(),
  /** Extra allowed CORS origins, e.g. chrome-extension://<id>. Localhost is always allowed. */
  corsOrigins: z.array(z.string()).default([]),
  /** When false, cross-origin browser requests (Origin of another site) are refused, preflights included. Same-origin pages (this server's own dashboard) still work. */
  browserAccess: z.boolean().default(true),
  exposeRoutingHeaders: z.boolean().default(true),
  uiDir: z.string().optional(),
  maxBodyBytes: z.number().int().positive().default(4 * 1024 * 1024),
  /** Per-client requests per minute across /v1 (0 disables). */
  clientRateLimitPerMin: z.number().int().min(0).default(600),
  discoverLocal: z.boolean().default(true),
  /** A stream fails with a timeout (and the next candidate is tried if nothing was sent yet) after this much silence between chunks. */
  streamIdleTimeoutMs: z.number().int().min(1000).default(60_000),
  /** A call with no first byte (response headers; a stream's first chunk) after this long counts as stalled and is
   * retried once on the next eligible candidate (only before anything reached the client). */
  firstByteTimeoutMs: z.number().int().min(1000).default(25_000),
  /** Also apply it to buffered chat calls. Off by default: some providers send headers only once a long buffered answer is complete. */
  bufferedFirstByteTimeout: z.boolean().default(false),
  /** Live model discovery: each key's model list is refreshed in the background on this period (0 disables the timer). */
  modelDiscovery: z
    .object({
      refreshHours: z.number().min(0).default(6),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .prefault({}),
  /**
   * Operator-configured model ids per provider id, for providers whose API has no model listing
   * (`discovery: none`). A key's `models` field (comma-separated) adds ids for that key only.
   */
  providerModels: z.record(z.string(), z.array(z.string().min(1))).prefault({}),
  poller: z
    .object({
      enabled: z.boolean().default(true),
      concurrency: z.number().int().min(1).default(2),
      microProbe: z.boolean().default(false),
    })
    .prefault({}),
  routing: RoutingPolicy.prefault({}),
  /** Additional or overriding virtual models (same shape as the built-in table). */
  virtualModels: z.array(z.record(z.string(), z.unknown())).default([]),
  gate: z
    .object({
      /** Max request bytes per operation kind (falls back to maxBodyBytes). */
      maxBytes: z.record(z.string(), z.number().int().positive()).prefault({
        'image-edit': 25 * 1024 * 1024,
        'audio-transcription': 25 * 1024 * 1024,
        workflow: 25 * 1024 * 1024,
      }),
      /** Max bytes of a single uploaded file. */
      maxUploadBytes: z.number().int().positive().default(20 * 1024 * 1024),
      /** Accept caller-supplied workflow graphs. Off by default: workflow custom nodes can execute code. */
      allowCustomWorkflows: z.boolean().default(false),
      /** Lifetime of signed artifact URLs. */
      artifactTtlSec: z.number().int().positive().default(3600),
      /** Allow callers to pass image URLs that resolve to private/loopback addresses. */
      allowPrivateUrls: z.boolean().default(false),
    })
    .prefault({}),
  /** Directory of workflow templates (default <home>/workflows). */
  workflowsDir: z.string().optional(),
});
export type SuprovConfig = z.infer<typeof SuprovConfig>;
export type SuprovConfigInput = z.input<typeof SuprovConfig>;

export function suprovHome(): string {
  return process.env.SUPROV_HOME ?? join(homedir(), '.suprov');
}

export interface Paths {
  home: string;
  config: string;
  db: string;
  masterKeyFile: string;
  userProviders: string;
}

export function paths(home = suprovHome()): Paths {
  return {
    home,
    config: join(home, 'config.json'),
    db: join(home, 'suprov.db'),
    masterKeyFile: join(home, 'master.key'),
    userProviders: join(home, 'providers'),
  };
}

/** Loads (or creates on first run) the config file. Generates the local access token if missing. */
export function loadOrInitConfig(home = suprovHome()): { config: SuprovConfig; created: boolean; paths: Paths } {
  const p = paths(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  let raw: unknown = {};
  let created = false;
  if (existsSync(p.config)) raw = JSON.parse(readFileSync(p.config, 'utf8'));
  else created = true;
  const config = SuprovConfig.parse(raw);
  if (!config.accessToken) {
    config.accessToken = randomToken();
    created = true;
  }
  if (created) saveConfig(config, home);
  return { config, created, paths: p };
}

export function saveConfig(config: SuprovConfig, home = suprovHome()): void {
  const p = paths(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(p.config, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  chmodSync(p.config, 0o600);
}
