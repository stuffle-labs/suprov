import type { GateContext, DispatchResult } from '../../gate/context.js';

/** Level 1 of the strategy tree: one handler per operation kind. */
export interface ModalityHandler {
  handle(ctx: GateContext): Promise<DispatchResult>;
}
