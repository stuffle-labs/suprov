import type { OperationKind } from '../operation.js';
import type { GateContext } from '../context.js';
import { capture, settled } from '../context.js';
import type { GateStage, Next } from '../gate.js';
import type { PricingEngine } from '../pricing/strategies.js';
import { capacityTokens, type TokenCounter } from '../tokens/counters.js';
import { CapacityReservation } from '../../dispatch/routing/reservation.js';
import type { CapacityEngine } from '../../capacity/engine.js';

/** Predicts consumption with the TokenCounter strategy registered for the operation kind. */
export class TokenCountStage implements GateStage {
  readonly name = 'token-count';
  constructor(private readonly counters: Map<OperationKind, TokenCounter>) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    const counter = this.counters.get(ctx.op.kind);
    ctx.predicted = counter?.predict(ctx.op) ?? { inputTokens: 0, outputTokens: 0, requests: 1 };
    ctx.capacityTokens = capacityTokens(ctx.predicted);
    ctx.trace.push(`tokens:predicted(${ctx.capacityTokens})`);
    await next();
  }
}

/**
 * Owns the capacity reservation for the operation: the router reserves predicted units on each attempt
 * through it, and it settles with measured usage once the work completes (or releases on failure).
 */
export class QuotaReservationStage implements GateStage {
  readonly name = 'quota-reservation';
  constructor(private readonly capacity: CapacityEngine) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    const reservation = new CapacityReservation(this.capacity);
    ctx.reservation = reservation;
    try {
      await capture(ctx, next);
      const done = await settled(ctx);
      const o = ctx.result?.outcome;
      if (o && done.ok) {
        const u = ctx.result?.usage ?? ctx.predicted;
        reservation.settle(o.candidate, u ? capacityTokens(u) : ctx.capacityTokens, ctx.result?.headers);
        ctx.trace.push('quota:settled');
      }
    } finally {
      reservation.dispose();
    }
  }
}

/** Quotes the estimated cost before dispatch and the actual cost after completion. */
export class PricingStage implements GateStage {
  readonly name = 'pricing';
  constructor(private readonly pricing: PricingEngine) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    await next();
    const o = ctx.result?.outcome;
    if (o && ctx.predicted) ctx.estimatedCost = this.pricing.quote(o.candidate.provider, o.candidate.model, ctx.predicted);
    const done = await settled(ctx);
    if (o && done.ok) {
      ctx.actualCost = this.pricing.quote(o.candidate.provider, o.candidate.model, ctx.result?.usage ?? ctx.predicted ?? { inputTokens: 0, outputTokens: 0 });
      ctx.trace.push(`cost:${ctx.actualCost.unit}:${ctx.actualCost.usd.toFixed(6)}`);
    }
  }
}
