import { isLocalProvider } from '../../catalogue/schema.js';
import type { CapacityState } from '../../capacity/types.js';
import type { HealthTracker } from './health.js';
import { isFreeModel } from '../../catalogue/free.js';
import type { PlanInputs, ScoreFactor, Target } from './types.js';

function normLatency(p50?: number): number {
  if (p50 === undefined) return 0.5;
  if (p50 <= 300) return 1;
  if (p50 >= 8000) return 0;
  return 1 - (p50 - 300) / 7700;
}

const COST_BY_TIER: Record<string, number> = { trial: 0.4 };
/** A paid model a hint marks `cheap` scores above other paid ones (still below free). */
const CHEAP_PAID = 0.8;
const FREE_USE = 0.85;

/** The default composable score factors. Each is weighted by `RoutingPolicy.weights[weight]`. */
export function defaultScoreFactors(health: HealthTracker): ScoreFactor[] {
  return [
    { name: 'headroom', weight: 'headroom', value: (c) => c.capacity.headroomRatio },
    { name: 'latency', weight: 'latency', value: (c) => normLatency(health.p50(c.provider.id, c.model.id) ?? (isLocalProvider(c.provider) ? 400 : undefined)) },
    { name: 'reliability', weight: 'errorRate', value: (c) => 1 - health.errorRate(c.provider.id, c.model.id) },
    // Operator free-use models are spent last among free capacity (they burn prepaid credits).
    { name: 'cost', weight: 'cost', value: (c, inp) => (isFreeModel(c.provider, c.model) ? 1 : inp.freeUse?.flagged(c.provider, c.model) ? FREE_USE : Math.max(COST_BY_TIER[c.provider.freeTier] ?? 0, c.tags.includes('cheap') ? CHEAP_PAID : 0)) },
    { name: 'priority', weight: 'priority', value: (c, inp) => Math.max(0, Math.min(1, ((inp.settings[c.provider.id]?.priority ?? c.provider.defaultPriority ?? 0) + 10) / 20)) },
    {
      name: 'quality',
      weight: 'quality',
      value: (c, inp) => {
        const tier = c.model.qualityTier ?? 2;
        return inp.target.kind === 'virtual' && inp.target.def.preferSmall ? (4 - tier) / 3 : tier / 3;
      },
    },
    { name: 'local', weight: 'local', value: (c) => (isLocalProvider(c.provider) ? 1 : 0) },
  ];
}

/** Multiplicative adjustments applied after the weighted sum. */
const PENALTIES: Array<(c: Target & { capacity: CapacityState }) => number> = [
  (c) => (c.provider.status === 'experimental' ? 0.95 : 1),
  (c) => (c.capacity.confidence === 'stale' ? 0.97 : 1),
];

/** Weighted mean of score factors with virtual-model weight multipliers. */
export class Scorer {
  constructor(private readonly factors: ScoreFactor[]) {}

  score(c: Target & { capacity: CapacityState }, inp: PlanInputs): number {
    const base = inp.policy.weights as Record<string, number>;
    const mult = inp.target.kind === 'virtual' ? inp.target.def.weights : {};
    let parts = 0;
    let total = 0;
    for (const f of this.factors) {
      const w = (base[f.weight] ?? 0) * (mult[f.weight] ?? 1);
      parts += w * f.value(c, inp);
      total += w;
    }
    const s = PENALTIES.reduce((acc, p) => acc * p(c), parts / (total || 1));
    return Math.round(s * 10_000) / 10_000;
  }
}
