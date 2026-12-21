import type { ModelPricing, ModelSpec, PricingUnit, ProviderSpec } from '../../catalogue/schema.js';
import type { Measure } from '../tokens/counters.js';
import { isFreeModel } from '../../catalogue/free.js';

/** Computes USD cost for a measure under one pricing unit. */
export interface PricingStrategy {
  readonly unit: PricingUnit | 'free';
  cost(m: Measure, price: ModelPricing): number;
}

export class PerTokenPricing implements PricingStrategy {
  readonly unit = 'token' as const;
  cost(m: Measure, p: ModelPricing): number {
    return (m.inputTokens * (p.inputPerM ?? 0) + m.outputTokens * (p.outputPerM ?? 0)) / 1_000_000;
  }
}

/** Per image, scaled by resolution relative to a 1-megapixel image. */
export class PerImagePricing implements PricingStrategy {
  readonly unit = 'image' as const;
  cost(m: Measure, p: ModelPricing): number {
    return (m.images ?? 1) * (p.perImage ?? 0) * Math.max(1, m.megapixels ?? 1);
  }
}

export class PerSecondPricing implements PricingStrategy {
  readonly unit = 'second' as const;
  cost(m: Measure, p: ModelPricing): number {
    return (m.seconds ?? 0) * (p.perSecond ?? 0);
  }
}

export class PerCharacterPricing implements PricingStrategy {
  readonly unit = 'character' as const;
  cost(m: Measure, p: ModelPricing): number {
    return ((m.characters ?? 0) * (p.perMChars ?? 0)) / 1_000_000;
  }
}

export class PerRequestPricing implements PricingStrategy {
  readonly unit = 'request' as const;
  cost(m: Measure, p: ModelPricing): number {
    return (m.requests ?? 1) * (p.perRequest ?? 0);
  }
}

export class CreditsPricing implements PricingStrategy {
  readonly unit = 'credit' as const;
  cost(m: Measure, p: ModelPricing): number {
    return (m.requests ?? 1) * (p.creditsPerRequest ?? 0) * (p.usdPerCredit ?? 0);
  }
}

/** Free tiers and local runtimes. */
export class FreePricing implements PricingStrategy {
  readonly unit = 'free' as const;
  cost(): number {
    return 0;
  }
}

/** Which unit a price block implies when it does not name one. Ordered: first field present wins. */
const UNIT_FROM_FIELDS: Array<[keyof ModelPricing, PricingUnit]> = [
  ['perImage', 'image'],
  ['perSecond', 'second'],
  ['perMChars', 'character'],
  ['creditsPerRequest', 'credit'],
  ['perRequest', 'request'],
];

export interface PriceQuote {
  /** What this call costs the owner (0 on free tiers, and when no price is known). */
  usd: number;
  /** What it would cost at the model's known list price (0 when none is known); the "$ saved" basis. */
  referenceUsd: number;
  unit: PricingUnit | 'free';
  /** False when the call is paid but neither the catalogue nor the provider's listing reports a price. */
  priced: boolean;
}

/**
 * Resolves the pricing strategy for a (provider, model) from its known price (catalogue `modelHints` with a
 * cited source, or the price the provider's model listing reports), unit by name or implied by fields.
 * No price is ever guessed: an unknown price yields `priced: false`. Selection is by unit, never by provider.
 */
export class PricingEngine {
  private readonly strategies = new Map<string, PricingStrategy>();

  constructor(strategies: PricingStrategy[] = [new PerTokenPricing(), new PerImagePricing(), new PerSecondPricing(), new PerCharacterPricing(), new PerRequestPricing(), new CreditsPricing(), new FreePricing()]) {
    for (const s of strategies) this.strategies.set(s.unit, s);
  }

  register(s: PricingStrategy): void {
    this.strategies.set(s.unit, s);
  }

  private unitOf(p: ModelPricing): PricingUnit {
    return p.unit ?? UNIT_FROM_FIELDS.find(([f]) => p[f] !== undefined)?.[1] ?? 'token';
  }

  isFree(provider: ProviderSpec | undefined, model: ModelSpec | undefined): boolean {
    return isFreeModel(provider, model);
  }

  private cost(price: ModelPricing, m: Measure): { usd: number; unit: PricingUnit } {
    const unit = this.unitOf(price);
    return { usd: (this.strategies.get(unit) ?? this.strategies.get('token')!).cost(m, price), unit };
  }

  quote(provider: ProviderSpec | undefined, model: ModelSpec | undefined, m: Measure): PriceQuote {
    const list = model?.pricing ? this.cost(model.pricing, m) : undefined;
    if (this.isFree(provider, model)) return { usd: 0, referenceUsd: list?.usd ?? 0, unit: 'free', priced: true };
    if (!list) return { usd: 0, referenceUsd: 0, unit: 'token', priced: false };
    return { usd: list.usd, referenceUsd: list.usd, unit: list.unit, priced: true };
  }
}
