import type { Hono } from 'hono';
import type { RoutingPolicyPatch, SuprovConfig, SuprovConfigInput } from '../config.js';
import type { PrivacyMode } from '../types.js';
import type { KeySource } from '../secrets/keystore.js';
import type { Store } from '../store/store.js';
import type { Logger } from '../util/log.js';
import type { Gateway } from '../gateway.js';
import { GateError } from '../gate/errors.js';
import type { GateStage, StagePlacement } from '../gate/gate.js';
import type { OperationKind } from '../gate/operation.js';

declare module 'hono' {
  interface ContextVariableMap {
    principal: string;
    claims: Record<string, unknown>;
  }
}

export type AuthScope = 'v1' | 'admin';

export interface AuthResult {
  ok: boolean;
  /** Stable caller identity used for rate limiting and usage attribution. */
  principal?: string;
  status?: number;
  message?: string;
  /** Free-form claims an edition may attach (roles, tenant…). */
  claims?: Record<string, unknown>;
}

export interface AuthProvider {
  authenticate(req: Request, scope: AuthScope): Promise<AuthResult> | AuthResult;
}

/** Supplies routing policy overrides (e.g. pulled from a remote control plane). */
export interface PolicySource {
  get(): Promise<RoutingPolicyPatch | undefined>;
  put?(policy: RoutingPolicyPatch): Promise<void>;
  /** Called when the source has a newer revision; the gateway re-reads `get()`. */
  subscribe?(onChange: () => void): () => void;
}

export interface Telemetry {
  event(name: string, data?: Record<string, unknown>): void;
}

export interface RequestHookContext {
  requestId: string;
  /** Legacy endpoint name: `chat` for chat and chat-stream, otherwise the operation kind. */
  endpoint: 'chat' | 'embeddings' | 'models' | Exclude<OperationKind, 'chat-stream'>;
  kind: OperationKind;
  principal?: string;
  claims?: Record<string, unknown>;
  model: string;
  body?: unknown;
}

/** Per-request adjustments an edition may return from `onRequest` (e.g. a caller's minimum privacy). */
export interface RequestOverrides {
  privacy?: PrivacyMode;
  /** Consumer class: `free` routes among free models only; `paid` prefers `routing.primaryProviders`. */
  tier?: 'paid' | 'free';
  /** Paid tier: whether free models may serve when the primary providers cannot (default true). */
  freeFallback?: boolean;
}

export interface ResponseHookContext extends RequestHookContext {
  ok: boolean;
  status: number;
  providerId?: string;
  model: string;
  resolvedModel?: string;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  attempts: number;
  predictionMisses: number;
  /** Actual cost computed by the gate's PricingStage. */
  costUsd?: number;
  /** False when the call was paid but no price is known (catalogue or provider listing), so `costUsd` is 0. */
  costKnown?: boolean;
  /** Ordered gate decisions for this call. */
  trace?: string[];
}

/**
 * How the dashboard signs in, served unauthenticated at GET /auth-config. `token` = paste the local access
 * token (public edition); `oidc` = OpenID Connect authorization code + PKCE against `issuer` as a public client.
 */
export type UiAuthConfig = { mode: 'token' } | { mode: 'oidc'; issuer: string; clientId: string; scopes?: string[] };

export interface StoreContext {
  config: SuprovConfig;
  home: string;
  logger: Logger;
}

export interface EditionContext {
  config: SuprovConfig;
  store: Store;
  masterKey: Buffer;
  logger: Logger;
  home: string;
}

/**
 * Extension seam between the edition-agnostic core and a distribution. The public edition provides
 * a local token + encrypted keystore; other editions can swap in their own key source, caller auth,
 * policy source, telemetry sink and extra routes (e.g. an `/admin/v1` control-plane contract).
 */
export interface EditionPlugin {
  readonly name: string;
  /** Config defaults for this edition, applied over the persisted config and under explicit overrides. */
  configOverrides?: Partial<SuprovConfigInput>;
  /** Persistence for this edition (e.g. Postgres). Return undefined to use the built-in SQLite store. */
  store?(ctx: StoreContext): Store | undefined | Promise<Store | undefined>;
  keySource(ctx: EditionContext): KeySource | Promise<KeySource>;
  auth(ctx: EditionContext): AuthProvider;
  policySource?(ctx: EditionContext): PolicySource;
  telemetry?(ctx: EditionContext): Telemetry;
  extraRoutes?(app: Hono, gateway: Gateway): void;
  /**
   * Routes registered after `/admin/api` authentication and before the core admin routes, so they take
   * precedence (e.g. refusing operations another control plane owns).
   */
  adminOverrides?(app: Hono, gateway: Gateway): void;
  /** Dashboard sign-in method (default: local token). */
  uiAuth?(): UiAuthConfig;
  /**
   * Whether responses to this caller may reveal routing (provider/model headers, provider-qualified model
   * names, rejection details). Defaults to `config.exposeRoutingHeaders`; both must allow it.
   */
  exposeRouting?(claims: Record<string, unknown> | undefined): boolean;
  /** Narrows `/v1/models` to the ids this caller may request (e.g. a per-consumer allowlist). */
  filterModels?(claims: Record<string, unknown> | undefined, ids: string[]): string[];
  /** Throw a `HookRejection` to refuse a request (e.g. budget exceeded). */
  onRequest?(ctx: RequestHookContext): void | RequestOverrides | Promise<void | RequestOverrides>;
  onResponse?(ctx: ResponseHookContext): void | Promise<void>;
  /**
   * Extra gate stages (e.g. abuse guards, custom audit) inserted relative to built-in stages.
   * `onRequest`/`onResponse` are adapted into a stage placed after `policy` automatically.
   */
  gateStages?(gateway: Gateway): Array<{ stage: GateStage; placement: StagePlacement }>;
  /** Called once the gateway is fully started. */
  onStart?(gateway: Gateway): void | Promise<void>;
  onStop?(): void | Promise<void>;
}

/** Thrown by an edition hook or stage to refuse a request. */
export class HookRejection extends GateError {
  constructor(message: string, status = 403, code = 'rejected', retryAfterSec?: number) {
    super(message, status, code, retryAfterSec, status === 429 ? 'rate_limit_error' : 'permission_error');
    this.name = 'HookRejection';
  }
}
