import { hasAllTags } from '../../catalogue/tags.js';
import type { CapabilityMatcher, PlanInputs, ProviderMatcher, Target } from './types.js';
import type { ProviderSpec } from '../../catalogue/schema.js';
import { isLocalProvider } from '../../catalogue/schema.js';
import { isFreeModel, mayServeFree } from '../../catalogue/free.js';
import type { Protocol } from '../protocol/protocol.js';
import type { HealthTracker } from './health.js';
import type { AvailabilityTracker } from '../../capacity/availability.js';

/**
 * Why paid models are excluded, first match wins (a table): the paid kill switch, i.e. `denyPaid` on every target, a free-tier
 * consumer, a free-only virtual class, or `allowPaid: false` for virtual models. `freeUse: true` marks reasons an
 * operator free-use model (cheap model on prepaid credits, within its daily budget) may override.
 */
const PAID_EXCLUSIONS: Array<{ when: (inp: PlanInputs) => boolean; reason: (inp: PlanInputs) => string; freeUse: boolean }> = [
  { when: (inp) => inp.policy.denyPaid, reason: () => 'policy: paid models switched off', freeUse: false },
  { when: (inp) => inp.ctx.tier === 'free', reason: () => 'consumer tier free: free models only', freeUse: true },
  { when: (inp) => inp.target.kind === 'virtual' && inp.target.def.freeOnly, reason: (inp) => `${(inp.target as { def: { id: string } }).def.id} serves free models only`, freeUse: true },
  { when: (inp) => inp.target.kind === 'virtual' && !inp.policy.allowPaid, reason: () => 'policy: paid models disabled', freeUse: true },
];

const paidExclusion = (inp: PlanInputs) => PAID_EXCLUSIONS.find((x) => x.when(inp));

/** Free traffic: a free-tier consumer or a free-only virtual model. */
export const isFreeTraffic = (target: PlanInputs['target'], ctx: PlanInputs['ctx']): boolean => ctx.tier === 'free' || (target.kind === 'virtual' && target.def.freeOnly);

/** Privacy mode → provider filter (a table of predicates, not branches). */
const PRIVACY_RULES: Record<string, (p: ProviderSpec) => string | undefined> = {
  standard: () => undefined,
  'no-train': (p) => (isLocalProvider(p) || p.policy.trainsOnFreeData === false ? undefined : `privacy: no-train (trainsOnFreeData=${p.policy.trainsOnFreeData})`),
  'local-only': (p) => (isLocalProvider(p) ? undefined : 'privacy: local-only'),
};

export const PROVIDER_MATCHERS: ProviderMatcher[] = [
  { name: 'enabled', match: (p, _proto, inp) => (inp.settings[p.id]?.enabled === false ? { reason: 'disabled by user' } : undefined) },
  {
    name: 'protocol-supported',
    match: (p, proto: Protocol) => (proto.supported ? undefined : { reason: `api style ${p.apiStyle} not yet supported${proto.unsupportedReason ? `: ${proto.unsupportedReason}` : ''}` }),
  },
  { name: 'operation-supported', match: (p, proto, inp) => (proto.supports(inp.req.op) ? undefined : { reason: `${p.apiStyle} protocol has no ${inp.req.op}`, silent: inp.target.kind === 'virtual' }) },
  {
    name: 'privacy',
    match: (p, _proto, inp) => {
      const r = PRIVACY_RULES[inp.privacy]?.(p);
      return r ? { reason: r } : undefined;
    },
  },
  {
    // Paid-tier callers without free fallback stay on the primary (paid) providers when the operator named any.
    name: 'paid-tier-primary',
    match: (p, _proto, inp) =>
      inp.ctx.tier === 'paid' && inp.ctx.freeFallback === false && inp.policy.primaryProviders.length && !inp.policy.primaryProviders.includes(p.id)
        ? { reason: 'consumer tier paid: primary providers only (free fallback off)', silent: inp.target.kind === 'virtual' }
        : undefined,
  },
  {
    name: 'paid-provider',
    match: (p, _proto, inp) => {
      if (mayServeFree(p)) return undefined;
      const x = paidExclusion(inp);
      if (!x || (x.freeUse && inp.freeUse?.rule(p))) return undefined;
      return { reason: `${x.reason(inp)} (freeTier=${p.freeTier})` };
    },
  },
];

const TAG_LABELS: Partial<Record<string, string>> = { tools: 'tool-calling' };

const name = (t: Target) => `${t.provider.id}/${t.model.id}`;

export const CAPABILITY_MATCHERS: CapabilityMatcher[] = [
  // The transport refuses gated models anyway; filtering here keeps them out of every plan (and fallback queue).
  { name: 'model-gate', match: (t) => (t.protocol.parts.transport.allows(t.provider.id, t.model.id) ? undefined : { reason: 'model gate: disabled on this provider' }) },
  { name: 'model-id', match: (t, inp) => (inp.target.kind !== 'virtual' && t.model.id !== inp.target.modelId ? { reason: '', silent: true } : undefined) },
  {
    name: 'virtual-class',
    match: (t, inp) => {
      if (inp.target.kind !== 'virtual') return undefined;
      const d = inp.target.def;
      const ok = hasAllTags(t.tags, d.require) && !d.exclude.some((x) => t.tags.includes(x)) && (!d.requireAny || d.requireAny.some((g) => hasAllTags(t.tags, g)));
      return ok && d.kinds.includes(inp.req.op) ? undefined : { reason: '', silent: true };
    },
  },
  {
    name: 'operation-tags',
    match: (t, inp) => {
      if (hasAllTags(t.tags, inp.req.tags)) return undefined;
      return { reason: `not a ${inp.req.op} model (needs ${inp.req.tags.join(', ')})`, silent: inp.target.kind === 'virtual' };
    },
  },
  {
    name: 'required-tags',
    match: (t, inp) => {
      const missing = (inp.ctx.requireTags ?? []).filter((x) => !t.tags.includes(x));
      return missing.length ? { reason: `no ${missing.map((m) => TAG_LABELS[m] ?? m).join(', ')} support` } : undefined;
    },
  },
  {
    name: 'paid-model',
    match: (t, inp) => {
      if (isFreeModel(t.provider, t.model)) return undefined;
      const x = paidExclusion(inp);
      if (!x) return undefined;
      if (x.freeUse && inp.freeUse?.flagged(t.provider, t.model)) {
        return inp.freeUse.allows(t.provider, t.key, t.model) ? undefined : { reason: `capacity: free-use budget for ${t.provider.id} spent today`, retryAt: inp.freeUse.status(t.provider, t.key)?.resetsAt };
      }
      return { reason: x.reason(inp) };
    },
  },
  {
    name: 'context-window',
    match: (t, inp) => {
      const ctxWin = t.model.contextWindow ?? t.model.limits?.contextWindow ?? t.provider.limits.contextWindow;
      return ctxWin && inp.req.estTokens > ctxWin ? { reason: `context window ${ctxWin} < ${inp.req.estTokens}` } : undefined;
    },
  },
];

/** Targets cooling down after a failure that would repeat (see COOLDOWN_RULES), e.g. an undeployed model's 404. */
export function cooldownMatcher(health: HealthTracker): CapabilityMatcher {
  return {
    name: 'cooldown',
    match: (t) => {
      const u = health.unavailable(t.provider.id, t.key.id, t.model.id);
      return u ? { reason: `cooling down: ${u.reason}`, retryAt: u.until, silent: false } : undefined;
    },
  };
}

/** Targets whose provider key is suspended, exhausted, failing (circuit open) or has a failed credential. */
export function availabilityMatcher(availability: AvailabilityTracker): CapabilityMatcher {
  return {
    name: 'availability',
    match: (t) => {
      if (availability.routable(t.provider.id, t.key.id)) return undefined;
      const s = availability.get(t.provider.id, t.key.id);
      return { reason: `capacity: ${s.state}: ${s.reason}`, retryAt: s.until, silent: false };
    },
  };
}

export { name as targetName };
export type { PlanInputs };
