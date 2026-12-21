import type { Tag } from '../../catalogue/schema.js';
import { GateError } from '../errors.js';
import type { GateContext } from '../context.js';
import type { GateStage, Next } from '../gate.js';

/** Stamps the request id and receipt time into the trace. */
export class RequestIdStage implements GateStage {
  readonly name = 'request-id';
  async run(ctx: GateContext, next: Next): Promise<void> {
    ctx.trace.push(`request:${ctx.op.id}`, `kind:${ctx.op.kind}`);
    await next();
  }
}

/** Requires the caller's authentication result (attached by the HTTP auth middleware) on the operation. */
export class AuthContextStage implements GateStage {
  readonly name = 'auth-context';
  async run(ctx: GateContext, next: Next): Promise<void> {
    if (!ctx.op.principal) throw new GateError('unauthenticated operation', 401, 'unauthorized', undefined, 'authentication_error');
    ctx.trace.push(`principal:${ctx.op.principal}`);
    await next();
  }
}

export interface PolicyDeps {
  /** Routing policy privacy floor. */
  privacyFloor: () => 'standard' | 'no-train' | 'local-only';
  /** Edition model allowlist for this caller (undefined: everything). */
  modelAllowed?: (claims: Record<string, unknown>, model: string) => boolean;
  /** Tags the deployment always requires (e.g. `private`). */
  requiredTags?: () => Tag[];
}

/** Applies the privacy floor, deployment-required tags and the model allowlist. */
export class PolicyStage implements GateStage {
  readonly name = 'policy';
  constructor(private readonly deps: PolicyDeps) {}
  async run(ctx: GateContext, next: Next): Promise<void> {
    ctx.privacy = ctx.op.requirements.privacy;
    ctx.trace.push(`privacy-floor:${this.deps.privacyFloor()}`);
    for (const t of this.deps.requiredTags?.() ?? []) if (!ctx.requireTags.includes(t)) ctx.requireTags.push(t);
    if (this.deps.modelAllowed && !this.deps.modelAllowed(ctx.op.claims, ctx.op.requestedModel)) {
      throw new GateError(`model ${ctx.op.requestedModel} is not allowed`, 403, 'model_not_allowed', undefined, 'permission_error');
    }
    await next();
  }
}
