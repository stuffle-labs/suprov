import { useState } from 'react';
import { useApp } from '../lib/app';
import { countdown } from '../lib/format';
import { contextText, filterModels, priceText } from '../lib/keyfields';
import { gateAllows, switchMode, toggleModel, type GateMode, type ModelGate } from '../lib/modelGate';
import type { OfferedModel } from '../lib/types';
import { Toggle } from './ui';

const MODE_TEXT: Record<GateMode | 'none', string> = {
  none: 'Every model of this provider may be used.',
  allowlist: 'Allowlist: only the models switched on may be used. Models discovered later stay off until you switch them on.',
  denylist: 'Denylist: every model may be used except those switched off. Models discovered later are on.',
};

/**
 * "Models (N)" on a provider card: expands to the models the provider's keys offer (id, capability chips, context,
 * free/paid and price, cooling down), with a search box. Loads when first opened.
 */
/**
 * With `onGate`, each model has an on/off switch and the provider a gate mode (allowlist / denylist), enforced by the
 * gateway before every upstream call.
 */
export function ModelList({ providerId, count, now, gate, onGate }: { providerId: string; count: number; now: number; gate?: ModelGate | null; onGate?: (g: ModelGate | null) => Promise<void> }) {
  const { client } = useApp();
  const [busy, setBusy] = useState(false);
  async function applyGate(next: ModelGate | null) {
    if (!onGate) return;
    setBusy(true);
    try {
      await onGate(next);
    } finally {
      setBusy(false);
    }
  }

  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<OfferedModel[]>();
  const [error, setError] = useState<string>();
  const [q, setQ] = useState('');

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !items) {
      try {
        setItems(await client.providerModels(providerId));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }

  const shown = items ? filterModels(items, q) : [];
  const offered = (items ?? []).map((m) => m.id);
  const mode: GateMode | 'none' = gate?.mode ?? 'none';
  return (
    <div className="mt-4">
      <button type="button" className="text-[13px] font-semibold text-ink-2 hover:text-ink" aria-expanded={open} aria-controls={`models-${providerId}`} onClick={() => void toggle()}>
        {open ? '▾' : '▸'} Models ({count})
      </button>
      {open && (
        <div id={`models-${providerId}`} className="mt-2 flex flex-col gap-2">
          {error && <p className="text-[12.5px] text-bad" role="alert">{error}</p>}
          {!items && !error && <p className="text-[12.5px] text-muted">Loading models…</p>}
          {items && onGate && (
            <div className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] bg-paper-2 px-2.5 py-2 text-[12.5px]">
              <label className="flex items-center gap-2">
                <span className="font-semibold text-ink-2">Model gate</span>
                <select className="field py-0.5" aria-label="Model gate mode" disabled={busy} value={mode} onChange={(e) => void applyGate(e.target.value === 'none' ? null : switchMode(gate, e.target.value as GateMode, offered))}>
                  <option value="none">Off (all models)</option>
                  <option value="allowlist">Allowlist</option>
                  <option value="denylist">Denylist</option>
                </select>
              </label>
              <p className="text-muted">{MODE_TEXT[mode]}</p>
            </div>
          )}
          {items && items.length > 8 && <input className="field" type="search" aria-label="Search models" placeholder="Search models or a capability…" value={q} onChange={(e) => setQ(e.target.value)} />}
          {items && (
            <ul className="flex max-h-80 flex-col gap-1.5 overflow-y-auto pr-1" aria-label="Models offered">
              {shown.map((m) => (
                <li key={m.id} className="rounded-[var(--radius-sm)] border border-line px-2.5 py-2 text-[12.5px]">
                  <div className="flex items-start gap-2">
                    <span className="mono min-w-0 flex-1 break-all text-ink" title={m.displayName ?? m.id}>{m.id}</span>
                    <span className={`chip shrink-0 ${m.free ? 'chip-ok' : ''}`}>{priceText(m)}</span>
                    {onGate && <Toggle checked={gateAllows(gate, m.id)} disabled={busy} label={`Use ${m.id}`} onChange={(on) => void applyGate(toggleModel(gate, m.id, on, offered))} />}
                  </div>
                  {!gateAllows(gate, m.id) && <p className="mt-1 text-[12px] font-semibold text-bad">Off: suprov never calls this model on this provider.</p>}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-muted">
                    {m.capabilities.map((c) => (
                      <span key={c} className="chip">{c}</span>
                    ))}
                    <span>ctx {contextText(m.contextWindow)}</span>
                    {m.status === 'cooling-down' && (
                      <span className="chip chip-warn" title={m.reason ?? undefined}>
                        Cooling down{m.until ? ` · ${countdown(Date.parse(m.until), now)}` : ''}
                      </span>
                    )}
                  </div>
                </li>
              ))}
              {shown.length === 0 && <li className="text-[12.5px] text-muted">{items.length ? 'No model matches.' : 'No models listed for these keys yet.'}</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
