import { z } from 'zod';
import { hintMatches } from '../../models/describe.js';
import { UpstreamError } from './types.js';

/**
 * Per-provider model gate: which models of one provider instance may be called at all.
 *
 * - `allowlist`: only the listed models (exact ids or globs). Anything else, including models discovered later,
 *   is refused (default deny).
 * - `denylist`: every model except the listed ones.
 *
 * Enforced in `Transport.send`, the one HTTP path every upstream call takes (chat, streams, embeddings, images,
 * probes, key tests, retries, fallbacks), so no routing path can reach a gated model. The router also filters gated
 * targets out up front, so a gated model is never even a candidate.
 */
export const ModelGateRule = z
  .object({
    mode: z.enum(['allowlist', 'denylist']).describe('allowlist: only these models (new ones are refused). denylist: all but these.'),
    models: z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9*?][A-Za-z0-9._:/*?@-]{0,199}$/, 'a model id or glob')).max(500).default([]),
  })
  .strict();
export type ModelGateRule = z.infer<typeof ModelGateRule>;
export type ModelGateRuleInput = z.input<typeof ModelGateRule>;

/** Mode → whether a model is allowed, given whether it is listed (a table, not branches). */
const ALLOWS: Record<ModelGateRule['mode'], (listed: boolean) => boolean> = {
  allowlist: (listed) => listed,
  denylist: (listed) => !listed,
};

/** Whether `rule` lets `model` through. No rule: allowed. A model-independent call (`''`) is never gated. */
export function gateAllows(rule: ModelGateRule | null | undefined, model: string): boolean {
  if (!rule || !model) return true;
  return ALLOWS[rule.mode](rule.models.some((m) => hintMatches(m, model)));
}

/** Catalogue model id behind an upstream id built from `quirks.modelTemplate` (e.g. `models/{model}`). */
export function catalogueModel(upstream: string, template?: string): string {
  if (!template || !upstream) return upstream;
  const [pre, post = ''] = template.split('{model}');
  return upstream.startsWith(pre) && upstream.endsWith(post) && upstream.length >= pre.length + post.length ? upstream.slice(pre.length, upstream.length - post.length) : upstream;
}

/** The live gate rules by provider id; loaded from provider settings, read on every upstream call. */
export class ModelGates {
  private rules = new Map<string, ModelGateRule>();

  /** Replaces every rule from provider settings (`{ [providerId]: { modelGate } }`). */
  load(settings: Record<string, { modelGate?: ModelGateRuleInput | null } | undefined>): void {
    const next = new Map<string, ModelGateRule>();
    for (const [id, s] of Object.entries(settings)) {
      if (!s?.modelGate) continue;
      const parsed = ModelGateRule.safeParse(s.modelGate);
      // An unreadable gate fails closed: nothing on that provider is callable.
      next.set(id, parsed.success ? parsed.data : { mode: 'allowlist', models: [] });
    }
    this.rules = next;
  }

  rule(providerId: string): ModelGateRule | undefined {
    return this.rules.get(providerId);
  }

  allows(providerId: string, model: string): boolean {
    return gateAllows(this.rules.get(providerId), model);
  }

  /** Throws a non-retryable 403 before any network call when the model is gated off on this provider. */
  assert(providerId: string, model: string): void {
    if (this.allows(providerId, model)) return;
    throw new UpstreamError(`model gate: ${model} is disabled on provider ${providerId}`, 'client', 403);
  }
}
