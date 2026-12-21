import type { ModelSpec, ProviderSpec, Tag } from '../../catalogue/schema.js';
import type { VirtualModelDef } from '../../catalogue/virtual-models.js';
import type { CapacityState } from '../../capacity/types.js';
import type { FreeUseBudget } from '../../capacity/free-use.js';
import type { RoutingPolicy } from '../../config.js';
import type { PrivacyMode, ProviderKey } from '../../types.js';
import type { Protocol, ProtocolOp } from '../protocol/protocol.js';

/** What a modality handler asks the router for. */
export interface RouteRequirements {
  /** Protocol operation every candidate's protocol must support. */
  op: ProtocolOp;
  /** Tags the model must carry for this operation (e.g. image-out). */
  tags: Tag[];
  /** Predicted capacity units (tokens for text; 0 for request-only budgets). */
  estTokens: number;
  promptTokens: number;
}

export interface RouteContext {
  sessionId?: string;
  privacy?: PrivacyMode;
  signal?: AbortSignal;
  /** Caller-required tags (`x-suprov-require`). */
  requireTags?: Tag[];
  /**
   * Consumer class. `free`: only free models (recurring free tiers, local, operator free-use models within budget),
   * whatever was requested. `paid`: `routing.primaryProviders` first, then free models as fallback when
   * `freeFallback` is not false. Absent: no class rules (the public edition).
   */
  tier?: ConsumerTier;
  freeFallback?: boolean;
}

export type ConsumerTier = 'paid' | 'free';

/** One (provider, key, model) a request could be sent to, before filtering and scoring. */
export interface Target {
  provider: ProviderSpec;
  key: ProviderKey;
  model: ModelSpec;
  protocol: Protocol;
  tags: Tag[];
}

export interface ScoredCandidate extends Target {
  score: number;
  capacity: CapacityState;
  affinity?: boolean;
}

export interface Rejection {
  target: string;
  reason: string;
  /** For capacity rejections: when headroom is expected back. */
  retryAt?: number;
}

/** A parsed requested model: virtual class, provider-pinned model, or a bare model id. */
export type ParsedTarget =
  | { kind: 'virtual'; def: VirtualModelDef }
  | { kind: 'explicit'; providerId: string; modelId: string }
  | { kind: 'bare'; modelId: string };

/** Inputs shared by every matcher and score factor for one planning pass. */
export interface PlanInputs {
  target: ParsedTarget;
  req: RouteRequirements;
  ctx: RouteContext;
  policy: RoutingPolicy;
  privacy: PrivacyMode;
  settings: Record<string, { enabled?: boolean; priority?: number }>;
  /** Whether this pass serves free traffic only (free tier or a free-only virtual model). */
  freeOnly: boolean;
  /** Operator free-use models of credit-funded providers (absent: none). */
  freeUse?: FreeUseBudget;
}

/** Result of one filter: undefined passes; a string rejects (`silent` drops without recording). */
export type MatchVerdict = undefined | { reason: string; silent?: boolean; retryAt?: number };

/** Provider-level filter (runs once per provider before keys/models are expanded). */
export interface ProviderMatcher {
  readonly name: string;
  match(p: ProviderSpec, protocol: Protocol, inp: PlanInputs): MatchVerdict;
}

/** Model-level filter. Capability matching is tag-based, never by model or provider identity. */
export interface CapabilityMatcher {
  readonly name: string;
  match(t: Target, inp: PlanInputs): MatchVerdict;
}

/** Contributes one weighted term to a candidate's score (0..1). */
export interface ScoreFactor {
  readonly name: string;
  /** Weight key in `RoutingPolicy.weights`. */
  readonly weight: string;
  value(c: Target & { capacity: CapacityState }, inp: PlanInputs): number;
}

/** Produces the universe of targets for a planning pass. */
export interface CandidateSource {
  targets(inp: PlanInputs): Iterable<{ provider: ProviderSpec; protocol: Protocol; expand: () => Target[]; noKey: boolean }>;
}
