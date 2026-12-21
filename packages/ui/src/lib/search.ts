/**
 * Dashboard search: what the command palette can find (a registry of sources: pages, page sections, routing
 * settings, providers, keys by label, models across providers, actions) and the Providers page filter (facets as
 * strategy tables). Everything is built from data the dashboard already loads; nothing typed into a search box is
 * ever executed or sent anywhere.
 */
import { rank, type Ranges, type SearchDoc } from './fuzzy';
import type { CapacityState, MaskedKey, ProviderView } from './types';

export type ItemKind = 'page' | 'section' | 'setting' | 'provider' | 'key' | 'model' | 'action';

export interface SearchItem extends SearchDoc {
  kind: ItemKind;
  group: string;
  /** In-app path (with `?query` / `#anchor`). */
  to?: string;
  action?: ActionId;
}

export type ActionId = 'toggle-theme' | 'lock' | `add-key:${string}`;

export const SCOPES: Array<{ id: '' | ItemKind; label: string }> = [
  { id: '', label: 'All' },
  { id: 'page', label: 'Pages' },
  { id: 'provider', label: 'Providers' },
  { id: 'model', label: 'Models' },
  { id: 'setting', label: 'Settings' },
  { id: 'action', label: 'Actions' },
];

/** Scope for Tab cycling: sections count as pages, keys as providers. */
export const scopeOf = (k: ItemKind): ItemKind => (k === 'section' ? 'page' : k === 'key' ? 'provider' : k);

const PAGES: Array<{ to: string; title: string; keywords: string[] }> = [
  { to: '/welcome', title: 'Get started', keywords: ['onboarding', 'add key', 'free tier', 'setup'] },
  { to: '/providers', title: 'Providers', keywords: ['headroom', 'keys', 'quota', 'priority'] },
  { to: '/routing', title: 'Routing', keywords: ['policy', 'privacy', 'weights', 'aliases'] },
  { to: '/usage', title: 'Usage', keywords: ['requests', 'tokens', 'savings', 'cost'] },
  { to: '/connect', title: 'Connect', keywords: ['base url', 'token', 'sdk', 'snippet', 'test'] },
];

/** Sections and settings inside pages (anchors are the section headings' ids). */
const SECTIONS: Array<{ kind: 'section' | 'setting'; to: string; title: string; page: string; keywords: string[] }> = [
  { kind: 'section', to: '/welcome#local-title', title: 'Local runtimes', page: 'Get started', keywords: ['ollama', 'llama.cpp', 'lm studio', 'vllm', 're-scan'] },
  { kind: 'setting', to: '/routing#privacy-h', title: 'Privacy mode', page: 'Routing', keywords: ['standard', 'no-train', 'local-only', 'training'] },
  { kind: 'setting', to: '/routing#privacy-h', title: 'Safety margin', page: 'Routing', keywords: ['headroom', 'buffer'] },
  { kind: 'setting', to: '/routing#privacy-h', title: 'Max attempts', page: 'Routing', keywords: ['retries', 'fallback'] },
  { kind: 'setting', to: '/routing#privacy-h', title: 'Allow paid providers', page: 'Routing', keywords: ['paid', 'byo', 'cost'] },
  { kind: 'setting', to: '/routing#weights-h', title: 'Scoring weights', page: 'Routing', keywords: ['headroom', 'latency', 'error rate', 'cost', 'priority', 'quality', 'local'] },
  { kind: 'setting', to: '/routing#virtual-h', title: 'Virtual models', page: 'Routing', keywords: ['auto', 'auto:fast', 'auto:embed', 'auto:image'] },
  { kind: 'setting', to: '/routing#alias-h', title: 'Model aliases', page: 'Routing', keywords: ['gpt-4o-mini', 'rename', 'map'] },
  { kind: 'section', to: '/usage#ts-h', title: 'Requests over time', page: 'Usage', keywords: ['chart', 'series'] },
  { kind: 'section', to: '/usage#share-h', title: 'Provider share', page: 'Usage', keywords: ['split'] },
  { kind: 'section', to: '/usage#miss-h', title: 'Prediction misses', page: 'Usage', keywords: ['fallbacks', 'no capacity'] },
  { kind: 'section', to: '/usage#tbl-h', title: 'Usage by model', page: 'Usage', keywords: ['table', 'tokens', 'cost'] },
  { kind: 'section', to: '/connect#snip-h', title: 'Client snippets', page: 'Connect', keywords: ['curl', 'python', 'node', 'openai sdk'] },
  { kind: 'section', to: '/connect#test-h', title: 'Live test', page: 'Connect', keywords: ['try', 'prompt', 'stream'] },
];

const ACTIONS: Array<{ id: ActionId; title: string; keywords: string[] }> = [
  { id: 'toggle-theme', title: 'Toggle theme', keywords: ['dark', 'light', 'appearance'] },
  { id: 'lock', title: 'Lock dashboard', keywords: ['sign out', 'log out', 'logout'] },
];

export interface SearchData {
  providers?: ProviderView[];
  keys?: MaskedKey[];
  /** `/v1/models` (provider models have `owned_by` = provider id; virtual models are owned by the gateway). */
  models?: Array<{ id: string; owned_by: string }>;
}

const enc = encodeURIComponent;

/** Source registry: each turns loaded data into palette items. */
export const SOURCES: Record<string, (d: SearchData) => SearchItem[]> = {
  pages: () => PAGES.map((p) => ({ id: `page:${p.to}`, kind: 'page' as const, group: 'Pages', title: p.title, keywords: p.keywords, to: p.to, boost: 0.06 })),
  sections: () => SECTIONS.map((s) => ({ id: `${s.kind}:${s.to}:${s.title}`, kind: s.kind, group: s.kind === 'setting' ? 'Routing settings' : 'Sections', title: s.title, subtitle: s.page, keywords: s.keywords, to: s.to })),
  actions: (d) => [
    ...ACTIONS.map((a) => ({ id: `action:${a.id}`, kind: 'action' as const, group: 'Actions', title: a.title, keywords: a.keywords, action: a.id })),
    ...(d.providers ?? [])
      .filter((p) => p.supported && p.status !== 'retired')
      .map((p) => ({ id: `action:add-key:${p.id}`, kind: 'action' as const, group: 'Actions', title: `Add key to ${p.displayName}`, keywords: [p.id, 'api key'], action: `add-key:${p.id}` as ActionId })),
  ],
  providers: (d) =>
    (d.providers ?? [])
      .filter((p) => p.status !== 'retired')
      .map((p) => ({
        id: `provider:${p.id}`,
        kind: 'provider' as const,
        group: 'Providers',
        title: p.displayName,
        subtitle: [p.configured ? 'configured' : 'catalogue', TIER_WORD[p.freeTier] ?? p.freeTier, p.operations.filter((o) => !INTERNAL_OPS.has(o)).join(', ')].join(' · '),
        keywords: [p.id, p.apiStyle, p.freeTier, ...p.operations],
        to: `/providers?q=${enc(p.id)}${p.configured ? '' : '&all=1'}`,
      })),
  keys: (d) => {
    const names = new Map((d.providers ?? []).map((p) => [p.id, p.displayName]));
    // Labels only: never the masked value or the key's fields.
    return (d.keys ?? []).filter((k) => !k.implicit).map((k) => ({ id: `key:${k.id}`, kind: 'key' as const, group: 'Keys', title: `${names.get(k.providerId) ?? k.providerId} · ${k.label}`, subtitle: 'Provider key', keywords: [k.providerId, k.label], to: `/providers?q=${enc(k.providerId)}` }));
  },
  models: (d) => {
    const names = new Map((d.providers ?? []).map((p) => [p.id, p.displayName]));
    return (d.models ?? []).map((m) => {
      const virtual = !names.has(m.owned_by);
      const bare = virtual ? m.id : m.id.slice(m.owned_by.length + 1) || m.id;
      return { id: `model:${m.id}`, kind: 'model' as const, group: 'Models', title: bare, subtitle: virtual ? 'Virtual model' : (names.get(m.owned_by) ?? m.owned_by), keywords: [m.id, m.owned_by], to: virtual ? '/routing#virtual-h' : `/providers?q=${enc(bare)}` };
    });
  },
};

/** Operations every API style has that say nothing to a person (streaming, listing). */
const INTERNAL_OPS = new Set(['chat-stream', 'models', 'workflow-status', 'video-status', 'video-cancel']);

const TIER_WORD: Record<string, string> = { daily: 'daily free', weekly: 'weekly free', monthly: 'monthly credit', trial: 'trial', 'self-host': 'self-host', none: 'paid' };

export const searchItems = (d: SearchData): SearchItem[] => Object.values(SOURCES).flatMap((s) => s(d));

/** Only in-app paths are followed. */
export const isInAppPath = (to: string) => to.startsWith('/') && !to.startsWith('//') && !/[\\\u0000-\u001f]/.test(to);

export interface Group {
  group: string;
  items: Array<{ item: SearchItem; ranges: Ranges }>;
}

/** Ranked, grouped results (groups ordered by their best match, `perGroup` each unless scoped). */
export function searchGroups(items: readonly SearchItem[], q: string, opts: { scope?: string; recent?: readonly string[]; perGroup?: number } = {}): Group[] {
  const pool = opts.scope ? items.filter((i) => scopeOf(i.kind) === opts.scope) : items;
  const groups = new Map<string, Group>();
  for (const r of rank(q, pool, { recent: opts.recent })) {
    const g = groups.get(r.item.group) ?? { group: r.item.group, items: [] };
    g.items.push({ item: r.item, ranges: r.ranges });
    groups.set(r.item.group, g);
  }
  const cap = opts.scope ? Infinity : (opts.perGroup ?? 5);
  return [...groups.values()].map((g) => ({ ...g, items: g.items.slice(0, cap) }));
}

// ── Providers page filter ──

type P = Pick<ProviderView, 'id' | 'displayName' | 'apiStyle' | 'freeTier' | 'operations' | 'configured' | 'local' | 'capacity' | 'status'>;

const best = (p: P): CapacityState | undefined => p.capacity.reduce<CapacityState | undefined>((b, c) => (!b || c.headroomRatio > b.headroomRatio ? c : b), undefined);
const exhausted = (p: P, now: number) => {
  const b = best(p);
  return !!b && ((!!b.exhaustedUntil && b.exhaustedUntil > now) || b.bindingConstraint === 'credits depleted');
};

export interface FacetDef {
  id: string;
  label: string;
  options: Record<string, { label: string; test: (p: P, now: number) => boolean }>;
}

const FREE = new Set(['daily', 'weekly', 'monthly']);
const ops = (...want: string[]) => (p: P) => want.some((o) => p.operations.includes(o));

/** Facets (strategy tables: option → predicate). OR within a facet, AND across facets. */
export const FACETS: FacetDef[] = [
  {
    id: 'status',
    label: 'Status',
    options: {
      available: { label: 'Available', test: (p, now) => p.configured && !exhausted(p, now) && (best(p)?.headroomRatio ?? 1) >= 0.1 },
      limited: { label: 'Limited', test: (p, now) => p.configured && !exhausted(p, now) && (best(p)?.headroomRatio ?? 1) < 0.1 },
      exhausted: { label: 'Exhausted', test: (p, now) => p.configured && exhausted(p, now) },
      nokey: { label: 'No key', test: (p) => !p.configured },
    },
  },
  {
    id: 'tier',
    label: 'Tier',
    options: {
      free: { label: 'Free', test: (p) => FREE.has(p.freeTier) },
      daily: { label: 'Daily', test: (p) => p.freeTier === 'daily' || p.freeTier === 'weekly' },
      monthly: { label: 'Monthly', test: (p) => p.freeTier === 'monthly' },
      trial: { label: 'Trial', test: (p) => p.freeTier === 'trial' },
      paid: { label: 'Paid', test: (p) => p.freeTier === 'none' },
      selfhost: { label: 'Self-host', test: (p) => p.freeTier === 'self-host' || p.local },
    },
  },
  {
    id: 'cap',
    label: 'Capability',
    options: {
      chat: { label: 'Chat', test: ops('chat') },
      embeddings: { label: 'Embeddings', test: ops('embeddings') },
      image: { label: 'Image', test: ops('image-generation', 'image-edit') },
      video: { label: 'Video', test: ops('video-generation') },
      speech: { label: 'Speech', test: ops('speech', 'audio-transcription') },
    },
  },
  {
    id: 'key',
    label: 'Key',
    options: {
      has: { label: 'Has key', test: (p) => p.configured },
      none: { label: 'No key yet', test: (p) => !p.configured },
    },
  },
];

export type Selection = Record<string, string[]>;

/** Nothing selected in a facet means any value. */
const anyOf = (sel: Selection, facet: string, values: readonly string[]) => !sel[facet]?.length || sel[facet]!.some((v) => values.includes(v));

export interface ProviderFilter {
  q: string;
  sel: Selection;
  all: boolean;
}

export function filterFromParams(params: URLSearchParams): ProviderFilter {
  const sel: Selection = {};
  for (const f of FACETS) {
    const v = (params.get(f.id) ?? '').split(',').filter((o) => Object.hasOwn(f.options, o));
    if (v.length) sel[f.id] = v;
  }
  return { q: params.get('q') ?? params.get('model') ?? '', sel, all: params.get('all') === '1' };
}

export function filterToParams(f: ProviderFilter, params: URLSearchParams): URLSearchParams {
  for (const d of FACETS) {
    const v = f.sel[d.id];
    if (v?.length) params.set(d.id, v.join(','));
    else params.delete(d.id);
  }
  params.delete('model');
  params.delete('addKey');
  if (f.q.trim()) params.set('q', f.q);
  else params.delete('q');
  if (f.all) params.set('all', '1');
  else params.delete('all');
  return params;
}

export function toggle(sel: Selection, facet: string, option: string): Selection {
  const cur = sel[facet] ?? [];
  const next = cur.includes(option) ? cur.filter((o) => o !== option) : [...cur, option];
  const out = { ...sel };
  if (next.length) out[facet] = next;
  else delete out[facet];
  return out;
}

/** Facet options a provider satisfies. */
export function valuesOf(p: P, now: number): Record<string, string[]> {
  return Object.fromEntries(FACETS.map((f) => [f.id, Object.entries(f.options).flatMap(([k, o]) => (o.test(p, now) ? [k] : []))]));
}

/** Filters that could match providers without a key search the whole catalogue. */
export const wantsCatalogue = (f: ProviderFilter) => f.all || !!f.q.trim() || (f.sel.status ?? []).includes('nokey') || (f.sel.key ?? []).includes('none') || (f.sel.tier ?? []).length > 0;

export interface ModelMatch {
  models: Array<{ id: string; ranges: Ranges }>;
  more: number;
}

/**
 * Facets, then the query: a provider matches by its name, id or traits, or by any model it serves (`modelsBy`:
 * provider id → model ids). Keeps the given order; returns the matching models per provider for the cards.
 */
export function filterProviders<T extends P>(providers: readonly T[], modelsBy: ReadonlyMap<string, readonly string[]>, f: ProviderFilter, now: number): { items: T[]; matches: Map<string, ModelMatch> } {
  const faceted = providers.filter((p) => {
    const v = valuesOf(p, now);
    return FACETS.every((d) => anyOf(f.sel, d.id, v[d.id]!));
  });
  const q = f.q.trim();
  const matches = new Map<string, ModelMatch>();
  if (!q) return { items: faceted, matches };
  const own = new Set(rank(q, faceted.map((p) => ({ id: p.id, title: p.displayName, keywords: [p.id, p.apiStyle, p.freeTier, ...p.operations] }))).map((r) => r.item.id));
  const keep = faceted.filter((p) => {
    const models = rank(q, (modelsBy.get(p.id) ?? []).map((m) => ({ id: m, title: m })), { threshold: 0.45 });
    if (models.length) matches.set(p.id, { models: models.slice(0, 5).map((r) => ({ id: r.item.id, ranges: r.ranges })), more: Math.max(0, models.length - 5) });
    return own.has(p.id) || models.length > 0;
  });
  return { items: keep, matches };
}
