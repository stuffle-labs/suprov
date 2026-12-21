import type { FreeTier, ModelPricing, ModelSpec, ProviderSpec } from './schema.js';

/**
 * The single definition of "free". Every consumer (routing matchers, scoring, tags, pricing, editions)
 * asks these predicates; nothing else may test `freeTier` for free-ness.
 */
export const RECURRING_FREE_TIERS: ReadonlySet<FreeTier> = new Set<FreeTier>(['daily', 'weekly', 'monthly', 'self-host']);

/** The provider's allowance refills (or it runs locally): its tier is free, though individual models may not be. */
export const hasRecurringFreeTier = (p: ProviderSpec): boolean => RECURRING_FREE_TIERS.has(p.freeTier);

const PRICE_FIELDS: ReadonlyArray<keyof ModelPricing> = ['inputPerM', 'outputPerM', 'perImage', 'perSecond', 'perMChars', 'perRequest', 'creditsPerRequest'];

/** True when a known price says the model costs money. */
export const hasListedPrice = (pricing: ModelPricing | undefined): boolean => !!pricing && PRICE_FIELDS.some((f) => ((pricing[f] as number | undefined) ?? 0) > 0);

/**
 * Whether calls to this model cost nothing. An explicit `free` hint decides. Otherwise the provider's tier
 * must be a recurring free one, the provider must not restrict free use to hinted models (aggregators whose
 * free pool is `*:free`), and no known price may be above zero.
 */
export function isFreeModel(p: ProviderSpec | undefined, m: ModelSpec | undefined): boolean {
  if (m?.free !== undefined) return m.free;
  if (!p || !hasRecurringFreeTier(p) || p.freeModels === 'hinted') return false;
  return !hasListedPrice(m?.pricing);
}

/** Whether a provider can serve any free model at all (a cheap provider-level pre-filter for `isFreeModel`). */
export function mayServeFree(p: ProviderSpec): boolean {
  return (hasRecurringFreeTier(p) && p.freeModels !== 'hinted') || !!p.workflows?.length || (p.modelHints ?? []).some((h) => h.free === true);
}
