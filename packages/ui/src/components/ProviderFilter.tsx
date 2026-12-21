import { useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { FACETS, filterFromParams, filterProviders, filterToParams, toggle, valuesOf, wantsCatalogue, type ModelMatch, type ProviderFilter } from '../lib/search';
import type { ProviderView } from '../lib/types';
import { Highlight, isTyping } from './Search';

/**
 * Provider-level search for the Providers page: an instant filter box (provider names, ids, traits and the models each
 * provider serves) and facet chips with counts. State is in the URL (q, model, status, tier, cap, key, all).
 */
export function useProviderFilter(providers: readonly ProviderView[], models: readonly { id: string; owned_by: string }[], now: number, opts: { catalogue?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const filter = useMemo(() => filterFromParams(params), [params]);
  const set = (f: ProviderFilter) => setParams((p) => filterToParams(f, p), { replace: true });
  const modelsBy = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const x of models) if (x.id.startsWith(`${x.owned_by}/`)) m.set(x.owned_by, [...(m.get(x.owned_by) ?? []), x.id.slice(x.owned_by.length + 1)]);
    return m;
  }, [models]);
  const includeCatalogue = opts.catalogue || wantsCatalogue(filter);
  const pool = useMemo(() => providers.filter((p) => p.status !== 'retired' && (includeCatalogue || p.configured)), [providers, includeCatalogue]);
  const result = useMemo(() => filterProviders(pool, modelsBy, filter, now), [pool, modelsBy, filter, now]);
  const active = !!filter.q.trim() || Object.keys(filter.sel).length > 0;
  return { filter, set, result, includeCatalogue, active, total: providers.filter((p) => p.status !== 'retired').length };
}

export function ProviderFilterBar({ providers, filter, set, shown, total, now }: { providers: readonly ProviderView[]; filter: ProviderFilter; set: (f: ProviderFilter) => void; shown: number; total: number; now: number }) {
  const box = useRef<HTMLInputElement>(null);
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const p of providers) {
      if (p.status === 'retired') continue;
      for (const [f, vs] of Object.entries(valuesOf(p, now))) for (const v of vs) c.set(`${f}:${v}`, (c.get(`${f}:${v}`) ?? 0) + 1);
    }
    return c;
  }, [providers, now]);
  useEffect(() => {
    // "/" focuses the filter on this page (captured before the palette's own "/").
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || isTyping(e)) return;
      e.preventDefault();
      box.current?.focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);
  const active = !!filter.q.trim() || Object.keys(filter.sel).length > 0;
  return (
    <div role="search" aria-label="Filter providers" className="mb-6 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={box}
          type="search"
          className="field max-w-[460px] flex-1"
          aria-label="Filter providers or find a model"
          placeholder="Filter providers or find a model (e.g. gemini-2.5-flash)…"
          value={filter.q}
          onChange={(e) => set({ ...filter, q: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && filter.q) {
              e.preventDefault();
              e.stopPropagation();
              set({ ...filter, q: '' });
            }
          }}
        />
        {active && (
          <>
            <span className="num text-[12.5px] text-muted" aria-live="polite">
              {shown} of {total} providers
            </span>
            <button type="button" className="text-[12.5px] font-semibold text-signal underline" onClick={() => set({ q: '', sel: {}, all: filter.all })}>
              Clear filters
            </button>
          </>
        )}
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {FACETS.map((f) => (
          <div key={f.id} role="group" aria-label={f.label} className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-muted">{f.label}</span>
            {Object.entries(f.options).map(([id, o]) => (
              <button key={id} type="button" className="facet-chip" aria-pressed={(filter.sel[f.id] ?? []).includes(id)} onClick={() => set({ ...filter, sel: toggle(filter.sel, f.id, id) })}>
                {o.label}
                <span className="num opacity-70">{counts.get(`${f.id}:${id}`) ?? 0}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** "Matching models" under a card when the query matched models the provider serves. */
export function ModelMatches({ match }: { match: ModelMatch }) {
  return (
    <div className="mt-4 rounded-[var(--radius-sm)] bg-paper-2 px-3 py-2.5" aria-label="Matching models">
      <div className="text-[11px] font-semibold uppercase tracking-[0.1em] text-muted">Matching models</div>
      <ul className="mt-1.5 flex flex-wrap gap-1.5">
        {match.models.map((m) => (
          <li key={m.id} className="mono rounded-md bg-surface px-1.5 py-0.5 text-[12px] text-ink">
            <Highlight text={m.id} ranges={m.ranges} />
          </li>
        ))}
        {match.more > 0 && <li className="px-1 text-[12px] text-muted">+{match.more} more</li>}
      </ul>
    </div>
  );
}
