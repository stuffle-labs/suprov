import type { ModelSpec, ProviderSpec, Tag } from '../catalogue/schema.js';
import type { AttemptRecord, RouteOutcome } from '../dispatch/routing/router.js';
import type { Reservation } from '../dispatch/routing/reservation.js';
import type { ConsumerTier } from '../dispatch/routing/types.js';
import type { PrivacyMode } from '../types.js';
import { toGateError } from './errors.js';
import type { AnyOperation } from './operation.js';
import type { PriceQuote } from './pricing/strategies.js';
import type { Measure } from './tokens/counters.js';

/** What a modality handler returns. Streaming results expose `completion`, settled when the stream ends. */
export interface DispatchResult {
  /** The response body (non-streaming) or the stream to relay. */
  body: unknown;
  stream?: AsyncIterable<unknown>;
  /** Resolves when the work is fully finished (immediately for non-streaming). */
  completion: Promise<{ ok: boolean; error?: string }>;
  outcome?: RouteOutcome;
  /** Measured consumption (provider-reported or estimated). Updated by streams before `completion`. */
  usage?: Measure;
  /** Work continues after the response (async workflow runs); post-stages settle on `completion`. */
  background?: boolean;
  /** HTTP status for the response (default 200). */
  status?: number;
  /** Response media type for binary bodies (speech). */
  contentType?: string;
  headers?: Headers;
}

/** Final per-call record handed to accounting, audit and edition hooks. */
export interface GateRecord {
  ok: boolean;
  status: number;
  latencyMs: number;
  error?: { code: string; message: string };
}

/**
 * Mutable state carried through the pipeline. Stages read what earlier stages produced and add their
 * own findings; nothing outside the gate sees it except through `GateOutcome`.
 */
export interface GateContext {
  op: AnyOperation;
  startedAt: number;
  /** Ordered decisions (stage:result) for the audit trail. */
  trace: string[];
  /** Privacy floor after policy (only ever tightened). */
  privacy?: PrivacyMode;
  /** Consumer class set by an edition (free-tier callers route among free models only). */
  tier?: ConsumerTier;
  freeFallback?: boolean;
  /** Tags required by the caller and editions. */
  requireTags: Tag[];
  predicted?: Measure;
  /** Tokens to check/reserve against capacity. */
  capacityTokens: number;
  reservation?: Reservation;
  estimatedCost?: PriceQuote;
  actualCost?: PriceQuote;
  result?: DispatchResult;
  record?: GateRecord;
  /** Error captured by ErrorNormalizationStage for post-stages. */
  error?: unknown;
  /** Per-stage scratch space for edition stages (keyed by stage name). */
  bag: Record<string, unknown>;
  /** Called by DispatchStage when a response can be rendered. */
  markReady: () => void;
  /** Resolves when every stage, including post-processing, has finished. */
  finished: Promise<void>;
}

/** Waits for the dispatched work to complete (immediately when nothing was dispatched). */
export async function settled(ctx: GateContext): Promise<{ ok: boolean; error?: string }> {
  return ctx.result ? ctx.result.completion : { ok: !ctx.error };
}

export interface GateOutcomeInfo {
  provider?: ProviderSpec;
  model?: ModelSpec;
  attempts: AttemptRecord[];
  predictionMisses: number;
}

export function outcomeInfo(ctx: GateContext): GateOutcomeInfo {
  const o = ctx.result?.outcome;
  const details = (ctx.error as { details?: { attempts?: AttemptRecord[] } } | undefined)?.details;
  const attempts = o?.attempts ?? details?.attempts ?? [];
  return { provider: o?.candidate.provider, model: o?.candidate.model, attempts, predictionMisses: o?.predictionMisses ?? attempts.filter((a) => !a.ok).length };
}

/**
 * The final record of a call, derived the same way by every post-stage regardless of nesting order:
 * an error captured on the context wins; otherwise the dispatched work's completion decides.
 */
export async function finalRecord(ctx: GateContext): Promise<GateRecord> {
  if (ctx.record) return ctx.record;
  const latencyMs = performance.now() - ctx.startedAt;
  if (ctx.error) {
    const e = toGateError(ctx.error);
    return { ok: false, status: e.status, latencyMs, error: { code: e.code, message: e.message } };
  }
  const done = await settled(ctx);
  return { ok: done.ok, status: done.ok ? (ctx.result?.status ?? 200) : 502, latencyMs, ...(done.error ? { error: { code: 'stream_interrupted', message: done.error } } : {}) };
}

/** Runs `next`, capturing any error on the context (and rethrowing) so post-processing can see it. */
export async function capture(ctx: GateContext, next: () => Promise<void>): Promise<void> {
  try {
    await next();
  } catch (err) {
    ctx.error ??= err;
    throw err;
  }
}
