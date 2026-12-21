import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { Link } from 'react-router';
import { Sheet } from '../components/Dialog';
import { Bar, Ring } from '../components/Gauge';
import { IconDown, IconDrag, IconKey, IconPlus, IconRefresh, IconTrash, IconUp } from '../components/Icons';
import { KeyForm } from '../components/KeyForm';
import { ModelList } from '../components/ModelList';
import { ModelMatches, ProviderFilterBar, useProviderFilter } from '../components/ProviderFilter';
import { ConfidenceChip, Empty, PageHeader, Toggle, useToast } from '../components/ui';
import { useApp } from '../lib/app';
import { ago, countdown, pct, TIER_LABEL } from '../lib/format';
import { meters, nextReset, providerHeadroom } from '../lib/headroom';
import { useNow, usePoll } from '../lib/hooks';
import { modelSummary } from '../lib/models';
import type { CapacityState, MaskedKey, ProviderView } from '../lib/types';

const POLL_MS = 12_000;

/** New priorities for a reordered list: top = 10, then descending (clamped to the API's -10..10). */
export function prioritiesFor(order: string[]): Record<string, number> {
  return Object.fromEntries(order.map((id, i) => [id, Math.max(-10, 10 - i)]));
}

export function Providers() {
  const { client, refreshInfo } = useApp();
  const toast = useToast();
  const prov = usePoll(() => client.providers(), POLL_MS);
  const keys = usePoll(() => client.keys(), 30_000);
  const cap = usePoll(() => client.capacity(), POLL_MS);
  const now = useNow(1000);
  const [models, setModels] = useState<Array<{ id: string; owned_by: string }>>([]);
  useEffect(() => {
    client.models().then(setModels, () => setModels([]));
  }, [client]);
  // Provider-level search; its URL state (`all=1`) replaces the old local "Show catalogue" toggle.
  const search = useProviderFilter(prov.data ?? [], models, now);
  const showAll = search.includeCatalogue;
  const [adding, setAdding] = useState<ProviderView>();
  const [addKey, setAddKey] = useState(() => new URLSearchParams(location.search).get('addKey'));
  useEffect(() => {
    // `?addKey=<provider>` (the palette's "Add key to …") opens the key sheet once.
    const p = addKey ? prov.data?.find((x) => x.id === addKey) : undefined;
    if (!p) return;
    setAdding(p);
    setAddKey(null);
    search.set(search.filter);
  }, [addKey, prov.data]);
  const [dragId, setDragId] = useState<string>();
  const [overId, setOverId] = useState<string>();

  const list = useMemo(() => {
    const all = search.result.items.slice();
    return all.sort((a, b) => Number(b.configured) - Number(a.configured) || b.priority - a.priority || a.displayName.localeCompare(b.displayName));
  }, [search.result]);

  const keysBy = useMemo(() => {
    const m = new Map<string, MaskedKey[]>();
    for (const k of keys.data ?? []) m.set(k.providerId, [...(m.get(k.providerId) ?? []), k]);
    return m;
  }, [keys.data]);

  const capBy = useMemo(() => {
    const m = new Map<string, CapacityState[]>();
    for (const c of cap.data?.capacity ?? []) m.set(c.providerId, [...(m.get(c.providerId) ?? []), c]);
    return m;
  }, [cap.data]);

  const configured = (prov.data ?? []).filter((p) => p.configured);

  async function patch(p: ProviderView, body: { enabled?: boolean; priority?: number; modelGate?: ProviderView['modelGate'] }) {
    prov.setData((d) => d?.map((x) => (x.id === p.id ? { ...x, ...body } : x)));
    try {
      await client.patchProvider(p.id, body);
    } catch (e) {
      toast('bad', (e as Error).message);
      void prov.refresh();
    }
  }

  async function applyOrder(order: string[]) {
    const pr = prioritiesFor(order);
    const changed = order.filter((id) => prov.data?.find((p) => p.id === id)?.priority !== pr[id]);
    prov.setData((d) => d?.map((x) => (pr[x.id] !== undefined ? { ...x, priority: pr[x.id] } : x)));
    try {
      await Promise.all(changed.map((id) => client.patchProvider(id, { priority: pr[id] })));
      if (changed.length) toast('ok', 'Priority order saved');
    } catch (e) {
      toast('bad', (e as Error).message);
      void prov.refresh();
    }
  }

  function move(id: string, dir: -1 | 1) {
    const order = configured.sort((a, b) => b.priority - a.priority || a.displayName.localeCompare(b.displayName)).map((p) => p.id);
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    void applyOrder(order);
  }

  function onDrop(e: DragEvent, targetId: string) {
    e.preventDefault();
    const src = dragId;
    setDragId(undefined);
    setOverId(undefined);
    if (!src || src === targetId) return;
    const order = list.filter((p) => p.configured).map((p) => p.id);
    const from = order.indexOf(src);
    const to = order.indexOf(targetId);
    if (from < 0 || to < 0) return;
    order.splice(to, 0, ...order.splice(from, 1));
    void applyOrder(order);
  }

  async function removeKey(k: MaskedKey) {
    if (!confirm(`Remove key “${k.label}” (${k.masked})? This cannot be undone.`)) return;
    try {
      await client.removeKey(k.id);
      toast('ok', 'Key removed');
      await Promise.all([keys.refresh(), prov.refresh(), refreshInfo()]);
    } catch (e) {
      toast('bad', (e as Error).message);
    }
  }

  async function testKey(k: MaskedKey) {
    try {
      const v = await client.testKey(k.id);
      toast(v.ok ? 'ok' : 'bad', `${k.label}: ${v.message}`);
      await Promise.all([keys.refresh(), prov.refresh()]);
    } catch (e) {
      toast('bad', (e as Error).message);
    }
  }

  const orderIds = list.filter((p) => p.configured).map((p) => p.id);

  return (
    <>
      <PageHeader
        eyebrow="Providers"
        title="Live headroom, before every call"
        actions={
          <>
            <span className="text-[12.5px] text-muted" aria-live="polite">
              Updated {ago(prov.lastAt, now)}
            </span>
            <button className="btn btn-sm" onClick={() => void Promise.all([prov.refresh(), cap.refresh(), keys.refresh()])}>
              <IconRefresh size={15} /> Refresh
            </button>
            <button className="btn btn-sm" aria-pressed={showAll} onClick={() => search.set({ ...search.filter, all: !search.filter.all })}>
              {showAll ? 'Configured only' : 'Show catalogue'}
            </button>
          </>
        }
      >
        Each gauge is suprov’s prediction of what a key has left. Drag cards (or use the arrows) to set priority — higher cards win ties when scores are close.
      </PageHeader>

      {prov.error && !prov.data && <Empty title="Could not load providers">{prov.error.message}</Empty>}

      {prov.data && !configured.length && !showAll && (
        <Empty title="No providers configured yet" action={<Link className="btn btn-primary" to="/welcome">Add your first key</Link>}>
          suprov routes only to providers with a key or a detected local runtime.
        </Empty>
      )}

      {prov.data && (configured.length > 0 || showAll) && <ProviderFilterBar providers={prov.data} filter={search.filter} set={search.set} shown={list.length} total={search.total} now={now} />}
      {prov.data && search.active && list.length === 0 && <Empty title="No provider matches these filters">Clear a chip or the search, or try a model id such as gemini-2.5-flash.</Empty>}

      {!prov.data && !prov.error && (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="skeleton h-72" />
          ))}
        </div>
      )}

      <ul className="grid gap-5 md:grid-cols-2 xl:grid-cols-3" aria-label="Providers">
        {list.map((p, i) => {
          const draggable = p.configured;
          const rank = orderIds.indexOf(p.id);
          return (
            <li
              key={p.id}
              className={`rise ${overId === p.id && dragId !== p.id ? 'rounded-[var(--radius)] ring-2 ring-signal' : ''} ${dragId === p.id ? 'opacity-50' : ''}`}
              style={{ animationDelay: `${Math.min(i, 9) * 30}ms` }}
              draggable={draggable}
              onDragStart={(e) => {
                setDragId(p.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', p.id);
              }}
              onDragEnd={() => {
                setDragId(undefined);
                setOverId(undefined);
              }}
              onDragOver={(e) => {
                if (!dragId || !draggable) return;
                e.preventDefault();
                setOverId(p.id);
              }}
              onDrop={(e) => onDrop(e, p.id)}
            >
              <ProviderCard
                p={p}
                now={now}
                keys={keysBy.get(p.id) ?? []}
                models={capBy.get(p.id) ?? []}
                rank={rank}
                total={orderIds.length}
                onToggle={(v) => void patch(p, { enabled: v })}
                onMove={(d) => move(p.id, d)}
                onAdd={() => setAdding(p)}
                onRemoveKey={removeKey}
                onTestKey={testKey}
                onGate={(g) => patch(p, { modelGate: g })}
                extra={search.result.matches.get(p.id) && <ModelMatches match={search.result.matches.get(p.id)!} />}
              />
            </li>
          );
        })}
      </ul>

      <Sheet open={!!adding} onClose={() => setAdding(undefined)} title={adding ? `Add a ${adding.displayName} key` : ''} eyebrow="Keys">
        {adding && (
          <KeyForm
            provider={adding}
            providers={prov.data ?? []}
            onAdded={(_, v) => {
              toast(v?.ok === false ? 'bad' : 'ok', v?.ok === false ? 'Key saved, but the test failed' : 'Key added');
              void Promise.all([keys.refresh(), prov.refresh(), cap.refresh(), refreshInfo()]);
            }}
          />
        )}
      </Sheet>
    </>
  );
}

function statusOf(p: ProviderView, best?: CapacityState, now = Date.now()) {
  if (!p.supported) return { text: 'Not supported', cls: '' };
  if (!p.configured) return { text: 'No key', cls: '' };
  if (!p.enabled) return { text: 'Disabled', cls: '' };
  if (p.modelDiscovery.some((d) => d.state === 'needs-models')) return { text: 'Needs model ids', cls: 'chip-warn' };
  if (best?.bindingConstraint === 'credits depleted') return { text: 'Credits depleted', cls: 'chip-bad' };
  if (best?.exhaustedUntil && best.exhaustedUntil > now) return { text: 'Exhausted', cls: 'chip-bad' };
  if (p.health.errorRate > 0.5 && p.health.samples > 2) return { text: 'Failing', cls: 'chip-bad' };
  if (best && best.headroomRatio < 0.1) return { text: 'Low', cls: 'chip-warn' };
  return { text: 'Ready', cls: 'chip-ok' };
}

function ProviderCard({
  p,
  now,
  keys,
  models,
  rank,
  total,
  onToggle,
  onMove,
  onAdd,
  onRemoveKey,
  onTestKey,
  onGate,
  extra,
}: {
  p: ProviderView;
  now: number;
  keys: MaskedKey[];
  models: CapacityState[];
  rank: number;
  total: number;
  onToggle: (v: boolean) => void;
  onMove: (d: -1 | 1) => void;
  onAdd: () => void;
  onRemoveKey: (k: MaskedKey) => void;
  onTestKey: (k: MaskedKey) => void;
  /** Saves the provider's model gate (per-model on/off, allowlist or denylist). */
  onGate: (g: ProviderView['modelGate']) => Promise<void>;
  /** In the card's flow under the header (the search's matching models), so it never overlaps the next row. */
  extra?: React.ReactNode;
}) {
  const best = providerHeadroom(p.capacity);
  const st = statusOf(p, best, now);
  const reset = best ? nextReset(best, now) : undefined;
  const exhausted = !!(best?.exhaustedUntil && best.exhaustedUntil > now);
  const ms = best ? meters(best, p.limits) : [];
  const perModel = models.filter((m) => m.model !== '*').sort((a, b) => a.headroomRatio - b.headroomRatio);

  return (
    <article className={`card flex h-full flex-col p-5 ${p.enabled ? '' : 'opacity-70'}`} aria-labelledby={`p-${p.id}`}>
      <div className="flex items-start gap-3">
        {p.configured && (
          <span className="mt-1 hidden cursor-grab text-muted sm:block" title="Drag to reorder" aria-hidden="true">
            <IconDrag size={16} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 id={`p-${p.id}`} className="truncate text-[17px]">
              {p.displayName}
            </h2>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <span className={`chip chip-dot ${st.cls}`}>{st.text}</span>
            <span className="chip">{TIER_LABEL[p.freeTier] ?? p.freeTier}</span>
            {best && p.configured && <ConfidenceChip c={best.confidence} />}
          </div>
        </div>
        <Toggle checked={p.enabled} onChange={onToggle} label={`Route to ${p.displayName}`} disabled={!p.configured} />
      </div>
      {extra}

      {p.configured ? (
        <>
          <div className="mt-5 flex items-center gap-5">
            <Ring value={best?.headroomRatio ?? 0} exhausted={exhausted} label={`${p.displayName} headroom`} />
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-semibold uppercase tracking-[0.1em] text-muted">{exhausted ? 'Resets in' : 'Next reset'}</div>
              <div className="num mt-1 text-[22px] font-[650] tracking-[-0.02em] text-ink">{p.local ? '∞' : countdown(reset, now)}</div>
              <div className="mt-0.5 truncate text-[12.5px] text-muted" title={best?.bindingConstraint}>
                {p.local ? 'Local — no quota' : best?.bindingConstraint ? `Tightest: ${best.bindingConstraint}` : 'No binding limit yet'}
              </div>
            </div>
          </div>

          {ms.length > 0 && (
            <div className="mt-5 flex flex-col gap-3">
              {ms.map((m) => (
                <Bar key={m.key} label={m.label} ratio={m.ratio} remaining={m.remaining} limit={m.limit} unit={m.key === 'credits' ? '$' : undefined} />
              ))}
            </div>
          )}

          <dl className="mt-5 grid grid-cols-3 gap-2 text-center">
            {[
              ['p50', p.health.p50Ms !== undefined ? `${Math.round(p.health.p50Ms)} ms` : '—'],
              ['errors', p.health.samples ? pct(p.health.errorRate) : '—'],
              ['models', modelSummary(p).value],
            ].map(([k, v]) => (
              <div key={k} className="rounded-[var(--radius-sm)] bg-paper-2 px-2 py-2">
                <dt className="text-[11px] font-semibold uppercase tracking-[0.1em] text-muted">{k}</dt>
                <dd className="num mt-0.5 text-[14px] font-semibold text-ink">{v}</dd>
              </div>
            ))}
          </dl>
          {p.modelCount === 0 && <p className="mt-2 text-[12.5px] text-muted">{modelSummary(p).text}</p>}
          {p.modelCount > 0 && <ModelList providerId={p.id} count={p.modelCount} now={now} gate={p.modelGate} onGate={onGate} />}
          {(p.health.unavailable ?? []).length > 0 && (
            <ul className="mt-2 flex flex-col gap-1 text-[12.5px] text-muted">
              {p.health.unavailable!.slice(0, 5).map((u) => (
                <li key={`${u.keyId}|${u.model}`} className="truncate" title={u.reason}>
                  <span className="mono">{u.model}</span> out of routing for {countdown(u.until, now)} — {u.reason}
                </li>
              ))}
            </ul>
          )}

          {perModel.length > 1 && (
            <details className="group mt-4">
              <summary className="text-[13px] font-semibold text-ink-2 hover:text-ink">Per-model headroom ({perModel.length})</summary>
              <ul className="mt-3 flex flex-col gap-2.5">
                {perModel.slice(0, 12).map((m) => (
                  <li key={`${m.keyId}|${m.model}`}>
                    <Bar label={m.model} ratio={m.headroomRatio} remaining={m.remainingRequests} unit={undefined} />
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="mt-5">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-[13px] font-semibold text-ink-2">Keys</h3>
              <button className="btn btn-ghost btn-sm" onClick={onAdd} disabled={!p.supported}>
                <IconPlus size={14} /> Add key
              </button>
            </div>
            <ul className="flex flex-col gap-1.5">
              {keys.map((k) => {
                const v = k.lastValidation;
                return (
                  <li key={k.id} className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-line px-3 py-2">
                    <IconKey size={15} className="shrink-0 text-muted" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-ink">{k.label}</div>
                      <div className="mono truncate text-[11.5px] text-muted">{k.implicit ? 'auto-discovered' : k.masked || 'no secret (keyless)'}</div>
                    </div>
                    {v && <span className={`h-2 w-2 shrink-0 rounded-full ${v.ok ? 'bg-ok' : 'bg-bad'}`} title={`${v.message} (${ago(v.checkedAt, now)})`} aria-label={v.ok ? 'Last test passed' : 'Last test failed'} />}
                    <button className="btn btn-ghost btn-icon !h-7 !w-7" onClick={() => onTestKey(k)} aria-label={`Test key ${k.label}`} title="Test">
                      <IconRefresh size={14} />
                    </button>
                    {!k.implicit && (
                      <button className="btn btn-ghost btn-icon btn-danger !h-7 !w-7" onClick={() => onRemoveKey(k)} aria-label={`Remove key ${k.label}`} title="Remove">
                        <IconTrash size={14} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="mt-auto flex items-center justify-between gap-2 pt-5">
            <span className="num text-[12.5px] text-muted">
              Priority {p.priority > 0 ? `+${p.priority}` : p.priority}
              {rank >= 0 && ` · #${rank + 1} of ${total}`}
            </span>
            <div className="flex gap-1">
              <button className="btn btn-icon !h-8 !w-8" onClick={() => onMove(-1)} disabled={rank <= 0} aria-label={`Move ${p.displayName} up`}>
                <IconUp size={16} />
              </button>
              <button className="btn btn-icon !h-8 !w-8" onClick={() => onMove(1)} disabled={rank < 0 || rank >= total - 1} aria-label={`Move ${p.displayName} down`}>
                <IconDown size={16} />
              </button>
            </div>
          </div>
        </>
      ) : (
        <div className="mt-5 flex flex-1 flex-col justify-end gap-3">
          <p className="text-[13px] text-muted">{p.supported ? 'Add a key to start routing here.' : `The ${p.apiStyle} API style is catalogued but not routable yet.`}</p>
          <button className="btn btn-sm self-start" onClick={onAdd} disabled={!p.supported}>
            <IconPlus size={14} /> Add key
          </button>
        </div>
      )}
    </article>
  );
}
