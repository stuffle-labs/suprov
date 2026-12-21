import type { GateContext } from './context.js';
import type { AnyOperation } from './operation.js';

export type Next = () => Promise<void>;

/** One single-responsibility step of the gate pipeline. */
export interface GateStage {
  readonly name: string;
  run(ctx: GateContext, next: Next): Promise<void>;
}

/** Where a stage is inserted relative to the built-in ones. */
export type StagePlacement = { after: string } | { before: string };

/**
 * THE gate. Every inbound operation passes through `execute`, which runs the ordered stage pipeline.
 * Stages wrap one another (onion model), so post-processing (accounting, audit) sees the final state —
 * including for streams, whose post-stages await stream completion.
 */
export class Gate {
  private stages: GateStage[];

  constructor(stages: GateStage[]) {
    this.stages = [...stages];
  }

  /** Stage names in execution order. */
  get order(): string[] {
    return this.stages.map((s) => s.name);
  }

  /** Inserts a stage (e.g. an edition's) relative to an existing one. */
  insert(stage: GateStage, at: StagePlacement): void {
    const anchor = 'after' in at ? at.after : at.before;
    const i = this.stages.findIndex((s) => s.name === anchor);
    if (i < 0) throw new Error(`gate: no stage named ${anchor}`);
    this.stages.splice('after' in at ? i + 1 : i, 0, stage);
  }

  /**
   * Runs the pipeline. Resolves once a response is ready: for streaming and background results that is as
   * soon as dispatch produced one (post-stages keep running and settle when the work completes, see
   * `ctx.finished`); for everything else after the whole pipeline finished.
   */
  async execute(op: AnyOperation): Promise<GateContext> {
    let markReady!: () => void;
    const ready = new Promise<void>((r) => (markReady = r));
    const ctx: GateContext = { op, startedAt: performance.now(), trace: [], requireTags: [...op.requirements.tags], capacityTokens: 0, bag: {}, markReady, finished: Promise.resolve() };
    const run = async (i: number): Promise<void> => {
      const stage = this.stages[i];
      if (!stage) return;
      await stage.run(ctx, () => run(i + 1));
    };
    ctx.finished = run(0)
      .catch((err) => {
        ctx.error ??= err;
      })
      .finally(markReady);
    await ready;
    if (!ctx.result?.stream && !ctx.result?.background) await ctx.finished;
    return ctx;
  }
}
