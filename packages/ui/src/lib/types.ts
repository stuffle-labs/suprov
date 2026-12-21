// Shapes returned by the gateway's /admin/api and /v1 endpoints (mirrors packages/core).
export type TriState = boolean | 'unknown';
export type FreeTier = 'daily' | 'weekly' | 'monthly' | 'trial' | 'self-host' | 'none';
export type Confidence = 'reported' | 'inferred' | 'stale';
export type PrivacyMode = 'standard' | 'no-train' | 'local-only';

export interface Limits {
  rps?: number;
  rpm?: number;
  rph?: number;
  rpd?: number;
  tpm?: number;
  tpd?: number;
  monthlyRequests?: number;
  monthlyTokens?: number;
  monthlyCreditsUsd?: number;
  weeklyTokens?: number;
  neuronsPerDay?: number;
  trialCreditsUsd?: number;
  trialTokens?: number;
  trialValidityDays?: number;
  contextWindow?: number;
  note?: string;
}

export interface CapacityState {
  providerId: string;
  keyId: string;
  keyLabel: string;
  model: string;
  remainingRequests?: number;
  remainingTokens?: number;
  remainingCredits?: number;
  windowResetsAt?: number;
  dailyResetsAt?: number;
  confidence: Confidence;
  lastUpdated?: number;
  exhaustedUntil?: number;
  headroomRatio: number;
  bindingConstraint?: string;
}

export interface HealthSnapshot {
  p50Ms?: number;
  errorRate: number;
  samples: number;
  lastError?: { at: number; message: string };
  lastOk?: number;
  /** Targets out of routing after a failure that would repeat (e.g. 404 model/deployment not found). */
  unavailable?: Array<{ providerId: string; keyId: string; model: string; until: number; reason: string }>;
}

export interface FieldView {
  name: string;
  label: string;
  description?: string;
  required: boolean;
  default?: string;
  pattern?: string;
  patternHint?: string;
  example?: string;
  options?: string[];
}

export interface ProviderFamily {
  id: string;
  label: string;
  surface: string;
  summary: string;
  order: number;
}

/** Which step of a key test failed (or `ok`), from core's models/diagnosis.ts. */
export type KeyTestStage = 'ok' | 'fields' | 'auth' | 'project' | 'listing' | 'quota' | 'rate-limit' | 'network' | 'upstream';

/** One model a provider's keys offer (GET /admin/api/providers/:id/models). */
export interface OfferedModel {
  id: string;
  displayName?: string;
  capabilities: Array<'chat' | 'embeddings' | 'image' | 'video' | 'speech'>;
  contextWindow: number | null;
  free: boolean;
  price: { unit: string; inputPerM?: number; outputPerM?: number; perImage?: number; perSecond?: number; perMChars?: number; perRequest?: number } | null;
  status: 'available' | 'cooling-down';
  until: string | null;
  reason: string | null;
  keys: string[];
  /** False when the provider's model gate refuses it. */
  enabled?: boolean;
}

export interface ProviderView {
  id: string;
  displayName: string;
  apiStyle: string;
  freeTier: FreeTier;
  status: string;
  local: boolean;
  supported: boolean;
  /** Operations the provider's API style serves (chat, embeddings, image-generation, speech, video-generation …). */
  operations: string[];
  enabled: boolean;
  priority: number;
  configured: boolean;
  policy: { trainsOnFreeData: TriState; cardRequired: TriState; commercialUseAllowedOnFree: TriState };
  limits: Limits;
  signupUrl?: string;
  keysUrl?: string;
  /** Per-key fields from the catalogue (same shape as core's FieldView). */
  authFields: FieldView[];
  /** Vendor family and surface (Google: AI Studio vs Vertex), for the surface chooser. */
  family?: ProviderFamily;
  keyOptional: boolean;
  /** Model discovery strategy; `none` when the provider API has no model listing. */
  discovery: string;
  /** `catalogue`: the listing is not what a key can call; keys need configured model ids (deployment names). */
  listing?: 'callable' | 'catalogue';
  /** Models discovered (max over keys); 0 until a key is added and discovery succeeds. */
  modelCount: number;
  modelDiscovery: KeyDiscoveryStatus[];
  modelGate?: import('./modelGate').ModelGate | null;
  health: HealthSnapshot;
  capacity: CapacityState[];
}

export interface KeyDiscoveryStatus {
  keyId: string;
  state: 'discovered' | 'not-listable' | 'not-yet-discovered' | 'needs-models';
  strategy: string;
  modelCount: number;
  discoveredAt?: number;
  attemptedAt?: number;
  error?: string;
  hint?: string;
}

export interface KeyValidation {
  ok: boolean;
  checkedAt: number;
  status?: number;
  message: string;
  modelsFound?: number;
  quota?: CapacityState;
  stage?: KeyTestStage;
  hint?: string;
}

export interface MaskedKey {
  id: string;
  providerId: string;
  label: string;
  masked: string;
  fields: Record<string, string>;
  implicit?: boolean;
  createdAt?: number;
  lastValidation?: KeyValidation;
}

export interface LocalRuntime {
  providerId: string;
  baseUrl: string;
  models: string[];
}

export interface Info {
  edition: string;
  version: string;
  baseUrl: string;
  providers: number;
  keys: number;
  localRuntimes: LocalRuntime[];
  catalogueIssues: Array<{ file: string; message: string }>;
}

export interface UsageBucket {
  t: number;
  requests: number;
  tokens: number;
  failures: number;
}

export interface Usage {
  period: string;
  since: number;
  requests: number;
  succeeded: number;
  failed: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  referenceCostUsd: number;
  savedUsd: number;
  attempts: number;
  predictionMisses: number;
  predictionMissRate: number;
  byProvider: Array<{ providerId: string; requests: number; tokens: number; failures: number; avgLatencyMs: number }>;
  bucketMs?: number;
  series?: UsageBucket[];
  router: { requests: number; attempts: number; predictionMisses: number; noCapacity: number };
}

export interface ScoringWeights {
  headroom: number;
  latency: number;
  errorRate: number;
  cost: number;
  priority: number;
  quality: number;
  local: number;
}

export interface RoutingPolicy {
  privacy: PrivacyMode;
  safetyMargin: number;
  maxAttempts: number;
  allowPaid: boolean;
  weights: ScoringWeights;
  aliases: Record<string, string>;
  sessionAffinityTtlSec: number;
}
