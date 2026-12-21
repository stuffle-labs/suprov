import type { ModalityHandler } from '../../dispatch/handlers/types.js';
import type { OperationKind } from '../operation.js';
import { GateError } from '../errors.js';
import type { GateContext } from '../context.js';
import type { GateStage, Next } from '../gate.js';

/** Hands the operation to the strategy tree: one ModalityHandler per operation kind, chosen by map lookup. */
export class DispatchStage implements GateStage {
  readonly name = 'dispatch';
  constructor(private readonly handlers: Map<OperationKind, ModalityHandler>) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    const handler = this.handlers.get(ctx.op.kind);
    if (!handler) throw new GateError(`operation ${ctx.op.kind} is not supported`, 501, 'not_supported');
    ctx.result = await handler.handle(ctx);
    const o = ctx.result.outcome;
    if (o) ctx.trace.push(`route:${o.candidate.provider.id}/${o.candidate.model.id}`, `attempts:${o.attempts.length}`, ...(o.predictionMisses ? [`prediction_miss:${o.predictionMisses}`] : []));
    ctx.markReady();
    await next();
  }
}
