export type Confidence = 'reported' | 'inferred' | 'stale';

/** Predicted capacity for one (provider, key, model) target. */
export interface CapacityState {
  providerId: string;
  keyId: string;
  keyLabel: string;
  model: string;
  remainingRequests?: number;
  remainingTokens?: number;
  remainingCredits?: number;
  /** Soonest reset of a short (≤ hour) window. */
  windowResetsAt?: number;
  /** Next daily reset (provider timezone). */
  dailyResetsAt?: number;
  confidence: Confidence;
  lastUpdated?: number;
  exhaustedUntil?: number;
  /** 0..1, the tightest remaining/limit ratio across known windows (1 when unlimited/unknown-but-local). */
  headroomRatio: number;
  /** Which constraint is the tightest, for display. */
  bindingConstraint?: string;
}

export interface HeadroomCheck {
  ok: boolean;
  reason?: string;
  state: CapacityState;
}

/** Normalised result of a credits/usage API probe. */
export interface CreditsSnapshot {
  remainingCredits?: number;
  limitCredits?: number;
  usageCredits?: number;
  remainingRequests?: number;
  limitRequests?: number;
  resetAt?: number;
  /** Currency of the credit figures (USD, INR …); absent = USD or provider units. */
  currency?: string;
  isFreeTier?: boolean;
  /** Catalogue limit overrides learned from the account (e.g. OpenRouter 1000 RPD after credit purchase). */
  limitOverrides?: Partial<Record<'rpm' | 'rpd' | 'tpm' | 'tpd', number>>;
  raw?: unknown;
}
