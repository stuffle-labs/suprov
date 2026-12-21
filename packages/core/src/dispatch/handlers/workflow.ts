import { randomUUID } from 'node:crypto';
import type { DispatchResult, GateContext } from '../../gate/context.js';
import { GateError } from '../../gate/errors.js';
import type { Operation } from '../../gate/operation.js';
import type { ArtifactStore } from '../../gate/security/artifacts.js';
import type { WorkflowResult } from '../protocol/types.js';
import type { Router } from '../routing/router.js';
import type { ModalityHandler } from './types.js';

export interface WorkflowRun {
  id: string;
  status: 'running' | 'succeeded' | 'failed';
  model: string;
  principal: string;
  createdAt: number;
  finishedAt?: number;
  /** Signed, expiring artifact URLs. */
  artifacts?: Array<{ url: string; mime: string; kind: string; filename: string }>;
  error?: string;
}

/** In-memory registry of workflow runs (bounded; finished runs expire with their artifacts). */
export class WorkflowRuns {
  private readonly runs = new Map<string, WorkflowRun>();
  constructor(private readonly max = 1_000) {}

  create(model: string, principal: string): WorkflowRun {
    const run: WorkflowRun = { id: `wf_${randomUUID()}`, status: 'running', model, principal, createdAt: Date.now() };
    this.runs.set(run.id, run);
    while (this.runs.size > this.max) this.runs.delete(this.runs.keys().next().value!);
    return run;
  }

  get(id: string): WorkflowRun | undefined {
    return this.runs.get(id);
  }
}

/**
 * The `workflow` modality: routes to a provider whose protocol runs workflows (a WorkflowEngine — ComfyUI
 * today; a server-side tool loop could be another engine) and returns signed artifact URLs. With
 * `wait: false` the run continues in the background and the response is the run handle (202).
 */
export class WorkflowHandler implements ModalityHandler {
  constructor(private readonly deps: { router: Router; artifacts: ArtifactStore; runs: WorkflowRuns; fetch?: typeof fetch; timeoutMs?: number }) {}

  async handle(ctx: GateContext): Promise<DispatchResult> {
    const op = ctx.op as Operation<'workflow'>;
    const run = this.deps.runs.create(op.requestedModel, op.principal);
    const origin = op.context.origin ?? '';
    let routed!: (o: Awaited<ReturnType<Router['execute']>>['outcome']) => void;
    const outcomeReady = new Promise<Awaited<ReturnType<Router['execute']>>['outcome']>((r) => (routed = r));
    const work = this.deps.router
      .execute<WorkflowResult>(
        op.requestedModel,
        { op: 'workflow', tags: [], estTokens: 0, promptTokens: 0 },
        (c) => c.protocol.run('workflow', op.payload, { provider: c.provider, key: c.key, model: c.model.id, fetch: this.deps.fetch, timeoutMs: this.deps.timeoutMs ?? 30 * 60_000 }),
        { privacy: ctx.privacy, tier: ctx.tier, freeFallback: ctx.freeFallback, requireTags: ctx.requireTags, reservation: ctx.reservation },
      )
      .then(({ value, outcome }) => {
        run.artifacts = value.artifacts.map((a) => ({ url: this.deps.artifacts.publish(a, origin), mime: a.mime, kind: a.kind, filename: a.filename }));
        run.status = 'succeeded';
        run.finishedAt = Date.now();
        routed(outcome);
        return outcome;
      });
    const failed = (err: unknown) => {
      run.status = 'failed';
      run.error = (err as Error).message;
      run.finishedAt = Date.now();
    };
    if (op.payload.wait !== false) {
      try {
        const outcome = await work;
        return { body: run, completion: Promise.resolve({ ok: true }), outcome, usage: { inputTokens: 0, outputTokens: 0, requests: 1, reported: true } };
      } catch (err) {
        failed(err);
        throw err;
      }
    }
    const completion = work.then(
      () => ({ ok: true }),
      (err) => {
        failed(err);
        return { ok: false, error: run.error };
      },
    );
    const result: DispatchResult = { body: { ...run }, status: 202, background: true, completion, usage: { inputTokens: 0, outputTokens: 0, requests: 1 } };
    void outcomeReady.then((o) => (result.outcome = o));
    return result;
  }
}

/** `GET /v1/workflows/runs/:id`: the owner of a run (same principal) can read its status. */
export class WorkflowStatusHandler implements ModalityHandler {
  constructor(private readonly runs: WorkflowRuns) {}
  async handle(ctx: GateContext): Promise<DispatchResult> {
    const op = ctx.op as Operation<'workflow-status'>;
    const run = this.runs.get(op.payload.runId);
    if (!run || run.principal !== op.principal) throw new GateError('workflow run not found', 404, 'not_found');
    return { body: run, completion: Promise.resolve({ ok: true }) };
  }
}
