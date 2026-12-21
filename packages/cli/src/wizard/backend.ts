import type { AddKeyInput, CapacityState, Gateway, KeyGuideView, KeyValidation, LocalRuntime, MaskedKey } from '@suprov/core';

/** Where the wizard stores keys: a running gateway's admin API, or the local encrypted key store directly. */
export interface WizardBackend {
  readonly kind: 'server' | 'local';
  guides(): Promise<KeyGuideView[]>;
  configured(): Promise<Set<string>>;
  addKey(input: AddKeyInput): Promise<{ key: MaskedKey; validation?: KeyValidation }>;
  removeKey(id: string): Promise<void>;
  /** Model ids the provider's keys unlock (after validation). */
  models(providerId: string): Promise<string[]>;
  discoverLocal(): Promise<LocalRuntime[]>;
  close(): Promise<void>;
}

export type AdminCall = (path: string, init?: RequestInit) => Promise<Response | undefined>;

async function json<T>(res: Response | undefined, what: string): Promise<T> {
  if (!res) throw new Error(`${what}: the gateway stopped answering`);
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(body.error?.message ?? `${what}: HTTP ${res.status}`);
  return body;
}

/** Uses a running `suprov start` so its in-memory state picks the key up at once. */
export function serverBackend(call: AdminCall): WizardBackend {
  return {
    kind: 'server',
    guides: async () => (await json<{ guides: KeyGuideView[] }>(await call('/key-guides'), 'key guides')).guides,
    configured: async () => new Set((await json<{ keys: MaskedKey[] }>(await call('/keys'), 'keys')).keys.filter((k) => !k.implicit).map((k) => k.providerId)),
    addKey: async (input) => json(await call('/keys', { method: 'POST', body: JSON.stringify({ ...input, validate: true }) }), 'add key'),
    removeKey: async (id) => void (await json(await call(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }), 'remove key')),
    models: async (providerId) => ((await json<{ models?: Array<{ id: string }> }>(await call(`/providers/${encodeURIComponent(providerId)}`), 'provider')).models ?? []).map((m) => m.id),
    discoverLocal: async () => (await json<{ localRuntimes: LocalRuntime[] }>(await call('/discover', { method: 'POST' }), 'discover')).localRuntimes,
    close: async () => {},
  };
}

/** Writes straight to the local encrypted key store (no server running). */
export function gatewayBackend(gw: Gateway): WizardBackend {
  return {
    kind: 'local',
    guides: async () => gw.keyGuides(),
    configured: async () => new Set(gw.allKeys().filter((k) => !k.implicit).map((k) => k.providerId)),
    addKey: (input) => gw.addKey({ ...input, validate: true }),
    removeKey: async (id) => void (await gw.removeKey(id)),
    models: async (providerId) => {
      const spec = gw.getProvider(providerId);
      if (!spec) return [];
      return [...new Set(gw.allKeys().filter((k) => k.providerId === providerId).flatMap((k) => gw.router.modelsFor(spec, k).map((m) => m.id)))];
    },
    discoverLocal: () => gw.discoverLocal(),
    close: () => gw.stop(),
  };
}

/** One line of headroom from a validation's quota snapshot. */
export function headroomLine(v: KeyValidation | undefined): string {
  const q = v?.quota as CapacityState | undefined;
  if (!q) return 'headroom: learned as you use it';
  const bits: string[] = [];
  if (q.remainingRequests !== undefined) bits.push(`${q.remainingRequests} requests`);
  if (q.remainingTokens !== undefined) bits.push(`${q.remainingTokens} tokens`);
  if (q.remainingCredits !== undefined) bits.push(`${q.remainingCredits} credits`);
  return bits.length ? `headroom now: ${bits.join(' · ')} (${q.confidence})` : `headroom ${Math.round(q.headroomRatio * 100)}% (${q.confidence}; limits learned at runtime)`;
}
