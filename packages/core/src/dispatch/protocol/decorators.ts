import type { Quirks } from '../../catalogue/schema.js';
import type { ProtocolContext } from './types.js';

export type RequestDecorator = (body: Record<string, unknown>, ctx: ProtocolContext) => Record<string, unknown>;

/** Fields suprov uses internally; never forwarded. */
const INTERNAL_FIELDS = ['x_suprov', 'suprov'];

const fill = (v: string | number | boolean, ctx: ProtocolContext) =>
  typeof v === 'string' ? v.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, n: string) => ctx.key.fields?.[n] ?? (n === 'model' ? ctx.model : '')) : v;

/** One decorator per declarative quirk; the composed chain is applied to every JSON request body. */
const DECORATORS: Array<(q: Quirks) => RequestDecorator | undefined> = [
  () => (b) => {
    for (const f of INTERNAL_FIELDS) delete b[f];
    return b;
  },
  (q) =>
    q.dropFields?.length
      ? (b) => {
          for (const f of q.dropFields!) delete b[f];
          return b;
        }
      : undefined,
  (q) =>
    q.renameFields
      ? (b) => {
          for (const [from, to] of Object.entries(q.renameFields!)) {
            if (from in b) {
              // An explicit target value wins (a caller sending both keeps max_completion_tokens)
              if (!(to in b)) b[to] = b[from];
              delete b[from];
            }
          }
          return b;
        }
      : undefined,
  (q) =>
    q.injectFields
      ? (b, ctx) => {
          for (const [k, v] of Object.entries(q.injectFields!)) b[k] = fill(v, ctx);
          return b;
        }
      : undefined,
];

export function composeDecorators(q: Quirks): RequestDecorator {
  const chain = DECORATORS.map((d) => d(q)).filter((d): d is RequestDecorator => !!d);
  return (body, ctx) => chain.reduce((b, d) => d(b, ctx), { ...body });
}

/** Named transforms for listed model ids, selectable from YAML `quirks.modelIdTransform`. */
export const MODEL_ID_TRANSFORMS: Record<string, (ids: string[]) => string[]> = {
  identity: (ids) => ids,
  'strip-models-prefix': (ids) => ids.map((id) => id.replace(/^models\//, '')),
};
