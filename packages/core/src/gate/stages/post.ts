import { RouterError } from '../../dispatch/routing/router.js';
import { UpstreamError } from '../../dispatch/protocol/types.js';
import type { Store } from '../../store/store.js';
import type { Telemetry } from '../../edition/types.js';
import { legacyEndpoint } from '../operation.js';
import { redact, type Logger } from '../../util/log.js';
import { GateError, toGateError } from '../errors.js';
import { capture, finalRecord, outcomeInfo, type GateContext } from '../context.js';
import type { GateStage, Next } from '../gate.js';

/**
 * Turns any failure into a GateError (so the HTTP layer renders one shape), records the final status and
 * latency, and lets post-stages run for failed calls too. Placed outermost-but-audit so audit sees errors.
 */
export class ErrorNormalizationStage implements GateStage {
  readonly name = 'error-normalization';
  constructor(private readonly logger: Logger) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    try {
      await next();
      ctx.record = await finalRecord(ctx);
    } catch (err) {
      const e = normalize(err, this.logger, ctx.op.id);
      ctx.error = e;
      ctx.record = await finalRecord(ctx);
      ctx.trace.push(`reject:${e.code}`);
      throw e;
    }
  }
}

export function normalize(err: unknown, logger: Logger, requestId: string): GateError {
  if (err instanceof GateError) return err;
  if (err instanceof UpstreamError) return new RouterError(err.message, err.status || 502, err.retryable ? 'upstream_failed' : 'upstream_rejected', { upstream: err });
  logger.error('unhandled gate error', { requestId, error: err as Error });
  return toGateError(err);
}

/** Persists usage, cost and prediction misses for every metered call (served or refused after policy). */
export class AccountingStage implements GateStage {
  readonly name = 'accounting';
  constructor(
    private readonly store: Store,
    private readonly logger: Logger,
    /** Read-only kinds that consume no provider capacity and are not usage. */
    private readonly unmetered: ReadonlySet<string> = new Set(['models', 'workflow-status']),
  ) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    if (this.unmetered.has(ctx.op.kind)) return next();
    try {
      await capture(ctx, next);
    } finally {
      const rec = await finalRecord(ctx);
      const info = outcomeInfo(ctx);
      const ok = rec.ok;
      const u = ctx.result?.usage ?? (ok ? ctx.predicted : undefined);
      await this.store
        .recordUsage({
          ts: Date.now(),
          requestId: ctx.op.id,
          endpoint: legacyEndpoint(ctx.op.kind),
          requestedModel: ctx.op.requestedModel,
          providerId: info.provider?.id,
          keyId: ctx.result?.outcome?.candidate.key.id,
          model: info.model?.id,
          promptTokens: u?.inputTokens ?? 0,
          completionTokens: u?.outputTokens ?? 0,
          latencyMs: rec.latencyMs,
          ok,
          status: rec.status,
          attempts: info.attempts.length,
          predictionMisses: info.predictionMisses,
          costUsd: ctx.actualCost?.usd ?? 0,
          referenceCostUsd: ok ? (ctx.actualCost?.referenceUsd ?? 0) : 0,
          client: ctx.op.context.client,
        })
        .catch((e) => this.logger.warn('usage record failed', { error: e as Error }));
    }
  }
}

/** Kinds that are pure reads; not worth an audit line each. */
const QUIET = new Set(['models', 'workflow-status']);

/** One structured, redacted log line per call plus a telemetry event with the full decision trace. */
export class AuditLogStage implements GateStage {
  readonly name = 'audit-log';
  constructor(private readonly logger: Logger, private readonly telemetry: () => Telemetry) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    try {
      await capture(ctx, next);
    } finally {
      const rec = await finalRecord(ctx);
      const info = outcomeInfo(ctx);
      const line = redact({
        requestId: ctx.op.id,
        kind: ctx.op.kind,
        principal: ctx.op.principal,
        model: ctx.op.requestedModel,
        provider: info.provider?.id,
        resolved: info.model?.id,
        status: rec.status,
        ok: rec.ok,
        latencyMs: Math.round(rec.latencyMs),
        tokens: ctx.result?.usage ? { in: ctx.result.usage.inputTokens, out: ctx.result.usage.outputTokens } : undefined,
        costUsd: ctx.actualCost?.usd,
        attempts: info.attempts.length,
        trace: ctx.trace,
        error: rec.error,
      }) as Record<string, unknown>;
      if (!QUIET.has(ctx.op.kind)) this.logger.info('gate', line);
      this.telemetry().event('gate.call', line);
    }
  }
}
