/** Per-provider model gate edits (pure): the UI toggles one model or switches the mode; the gateway enforces it. */
export type GateMode = 'allowlist' | 'denylist';
export interface ModelGate {
  mode: GateMode;
  models: string[];
}

/** Same matching as the gateway: exact id (case-insensitive) or a `*` / `?` glob. */
export function matches(pattern: string, id: string): boolean {
  if (!/[*?]/.test(pattern)) return pattern.toLowerCase() === id.toLowerCase();
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`, 'i').test(id);
}

const listed = (g: ModelGate, id: string) => g.models.some((m) => matches(m, id));
/** Mode → whether a listed / unlisted model is allowed (a table). */
const ALLOWS: Record<GateMode, (isListed: boolean) => boolean> = { allowlist: (l) => l, denylist: (l) => !l };

/** No gate: every model allowed; allowlist: only listed (models discovered later are refused); denylist: all but listed. */
export function gateAllows(gate: ModelGate | null | undefined, id: string): boolean {
  return !gate || ALLOWS[gate.mode](listed(gate, id));
}

/**
 * The gate after turning `id` on or off. Without a gate, turning one off starts a denylist. When a glob keeps the
 * model in its old state, that glob is expanded into the offered ids it covers (minus `id`), so the edit sticks.
 */
export function toggleModel(gate: ModelGate | null | undefined, id: string, on: boolean, offered: string[] = []): ModelGate {
  const g = gate ?? { mode: 'denylist' as const, models: [] };
  const wantListed = ALLOWS[g.mode](true) === on;
  if (wantListed) return { mode: g.mode, models: [...new Set([...g.models, id])].sort() };
  const models = g.models.flatMap((m) => (m === id ? [] : matches(m, id) ? offered.filter((o) => o !== id && matches(m, o)) : [m]));
  return { mode: g.mode, models: [...new Set(models)].sort() };
}

/** Switch mode keeping exactly the currently enabled offered models enabled. */
export function switchMode(gate: ModelGate | null | undefined, mode: GateMode, offered: string[]): ModelGate {
  return { mode, models: offered.filter((id) => ALLOWS[mode](true) === gateAllows(gate, id)).sort() };
}
