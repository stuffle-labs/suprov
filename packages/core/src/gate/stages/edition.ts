import type { EditionPlugin, RequestHookContext } from '../../edition/types.js';
import { capture, finalRecord, outcomeInfo, type GateContext } from '../context.js';
import type { GateStage, Next } from '../gate.js';
import type { Logger } from '../../util/log.js';
import { legacyEndpoint, type OperationKind } from '../operation.js';

function hookBase(ctx: GateContext): RequestHookContext {
  return {
    requestId: ctx.op.id,
    kind: ctx.op.kind,
    endpoint: legacyEndpoint(ctx.op.kind) as RequestHookContext['endpoint'],
    principal: ctx.op.principal,
    claims: ctx.op.claims,
    model: ctx.op.requestedModel,
    body: ctx.op.payload,
  };
}

/**
 * Adapts the legacy `onRequest` / `onResponse` edition hooks into one gate stage, so editions written
 * against the hook API keep working inside the pipeline. A request hook may refuse (throw) or tighten
 * privacy; the response hook sees usage, cost, attempts and the decision trace.
 */
export class EditionHooksStage implements GateStage {
  readonly name = 'edition-hooks';
  constructor(
    private readonly edition: EditionPlugin,
    private readonly logger: Logger,
    /** Read-only kinds the legacy hook contract never covered. */
    private readonly unhooked: ReadonlySet<OperationKind> = new Set(['models', 'workflow-status', 'video-status', 'video-cancel']),
  ) {}

  async run(ctx: GateContext, next: Next): Promise<void> {
    if (this.unhooked.has(ctx.op.kind)) return next();
    const base = hookBase(ctx);
    const overrides = await this.edition.onRequest?.(base);
    if (overrides?.privacy) ctx.privacy = stricter(ctx.privacy, overrides.privacy);
    if (overrides?.tier) {
      ctx.tier = overrides.tier;
      ctx.freeFallback = overrides.freeFallback;
      ctx.trace.push(`tier:${overrides.tier}`);
    }
    ctx.trace.push('edition:allow');
    try {
      await capture(ctx, next);
    } finally {
      if (this.edition.onResponse) {
        const rec = await finalRecord(ctx);
        const info = outcomeInfo(ctx);
        const u = ctx.result?.usage;
        await Promise.resolve(
          this.edition.onResponse({
            ...base,
            ok: rec.ok,
            status: rec.status,
            providerId: info.provider?.id,
            resolvedModel: info.provider && info.model ? `${info.provider.id}/${info.model.id}` : undefined,
            latencyMs: rec.latencyMs,
            promptTokens: u?.inputTokens,
            completionTokens: u?.outputTokens,
            attempts: info.attempts.length,
            predictionMisses: info.predictionMisses,
            costUsd: ctx.actualCost?.usd,
            costKnown: ctx.actualCost?.priced,
            trace: ctx.trace,
          }),
        ).catch((e) => this.logger.warn('onResponse hook failed', { error: e as Error }));
      }
    }
  }
}

const RANK = { standard: 0, 'no-train': 1, 'local-only': 2 } as const;
function stricter(a: keyof typeof RANK | undefined, b: keyof typeof RANK): keyof typeof RANK {
  return !a || RANK[b] > RANK[a] ? b : a;
}
