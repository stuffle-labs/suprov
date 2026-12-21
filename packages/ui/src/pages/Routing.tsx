import { useEffect, useId, useMemo, useState } from 'react';
import { IconPlus, IconShield, IconTrash } from '../components/Icons';
import { Empty, PageHeader, Toggle, useToast } from '../components/ui';
import { useApp } from '../lib/app';
import type { PrivacyMode, RoutingPolicy, ScoringWeights } from '../lib/types';

const PRIVACY: Array<{ id: PrivacyMode; label: string; desc: string }> = [
  { id: 'standard', label: 'Any provider', desc: 'Route anywhere with headroom. Some free tiers may use your prompts for training.' },
  { id: 'no-train', label: 'No training', desc: 'Only providers that state they do not train on free-tier data, plus local runtimes.' },
  { id: 'local-only', label: 'Local only', desc: 'Never leave this machine. Requests go only to local runtimes.' },
];

const WEIGHTS: Array<{ key: keyof ScoringWeights; label: string; desc: string }> = [
  { key: 'headroom', label: 'Headroom', desc: 'Prefer keys with the most predicted capacity left.' },
  { key: 'latency', label: 'Latency', desc: 'Prefer providers with a low median response time.' },
  { key: 'errorRate', label: 'Reliability', desc: 'Avoid providers that have been failing recently.' },
  { key: 'cost', label: 'Cost', desc: 'Free tiers first, then trial credit, then paid.' },
  { key: 'priority', label: 'Your priority', desc: 'How much the order on the Providers screen matters.' },
  { key: 'quality', label: 'Quality', desc: 'Prefer larger, frontier-class models.' },
  { key: 'local', label: 'Local first', desc: 'Prefer models running on this machine.' },
];


export function Routing() {
  const { client } = useApp();
  const toast = useToast();
  const [policy, setPolicy] = useState<RoutingPolicy>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [draftWeights, setDraftWeights] = useState<ScoringWeights>();
  const [aliasFrom, setAliasFrom] = useState('');
  const [aliasTo, setAliasTo] = useState('auto');
  // Virtual classes come from the gateway's own /v1/models listing (owned_by suprov), never a copy in the UI.
  const [virtual, setVirtual] = useState<Array<{ id: string; desc: string }>>();
  const id = useId();

  useEffect(() => {
    client
      .models()
      .then((ms) => setVirtual(ms.filter((m) => m.owned_by === 'suprov').map((m) => ({ id: m.id, desc: m.description ?? '' }))))
      .catch(() => setVirtual([]));
  }, [client]);

  useEffect(() => {
    client
      .routing()
      .then((p) => {
        setPolicy(p);
        setDraftWeights(p.weights);
      })
      .catch((e) => setError((e as Error).message));
  }, [client]);

  async function save(patch: Partial<RoutingPolicy>, msg = 'Routing policy saved') {
    setSaving(true);
    try {
      const p = await client.putRouting(patch);
      setPolicy(p);
      setDraftWeights(p.weights);
      toast('ok', msg);
    } catch (e) {
      toast('bad', (e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const weightsDirty = useMemo(() => !!policy && !!draftWeights && WEIGHTS.some((w) => policy.weights[w.key] !== draftWeights[w.key]), [policy, draftWeights]);
  const total = draftWeights ? WEIGHTS.reduce((s, w) => s + draftWeights[w.key], 0) || 1 : 1;

  if (error) return <Empty title="Could not load the routing policy">{error}</Empty>;
  if (!policy || !draftWeights) return <div className="skeleton h-96" aria-busy="true" />;

  const aliases = Object.entries(policy.aliases).sort(([a], [b]) => a.localeCompare(b));

  return (
    <>
      <PageHeader eyebrow="Routing" title="How suprov chooses a target">
        Every request is filtered by capability, privacy and predicted headroom, then the survivors are scored. Tune the policy here; changes apply to the next request.
      </PageHeader>

      <section className="card rise mb-6 p-6" aria-labelledby="privacy-h">
        <div className="flex items-center gap-2">
          <IconShield size={18} className="text-signal" />
          <h2 id="privacy-h" className="text-[18px]">
            Privacy mode
          </h2>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-3" role="radiogroup" aria-labelledby="privacy-h">
          {PRIVACY.map((m) => {
            const on = policy.privacy === m.id;
            return (
              <button
                key={m.id}
                role="radio"
                aria-checked={on}
                disabled={saving}
                onClick={() => !on && void save({ privacy: m.id }, `Privacy: ${m.label}`)}
                className={`rounded-[var(--radius-sm)] border p-4 text-left transition-colors ${on ? 'border-signal bg-glow' : 'border-line hover:border-line-strong'}`}
                style={{ transitionDuration: 'var(--dur-1)' }}
              >
                <span className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                  <span className={`grid h-4 w-4 place-items-center rounded-full border-2 ${on ? 'border-signal' : 'border-line-strong'}`}>{on && <span className="h-1.5 w-1.5 rounded-full bg-signal" />}</span>
                  {m.label}
                </span>
                <span className="mt-1.5 block text-[13px] leading-relaxed text-muted">{m.desc}</span>
              </button>
            );
          })}
        </div>
        <div className="divider my-5" />
        <div className="grid gap-5 sm:grid-cols-3">
          <div className="flex items-center justify-between gap-3 sm:col-span-1">
            <div>
              <div className="text-[14px] font-semibold text-ink">Allow paid & trial credit</div>
              <div className="text-[12.5px] text-muted">Free tiers still rank first.</div>
            </div>
            <Toggle checked={policy.allowPaid} onChange={(v) => void save({ allowPaid: v })} label="Allow paid and trial providers" disabled={saving} />
          </div>
          <div>
            <label className="label" htmlFor={`${id}-margin`}>
              Safety margin <span className="num font-normal text-muted">×{policy.safetyMargin.toFixed(2)}</span>
            </label>
            <input
              id={`${id}-margin`}
              type="range"
              min={1}
              max={3}
              step={0.05}
              className="w-full"
              defaultValue={policy.safetyMargin}
              onPointerUp={(e) => void save({ safetyMargin: Number((e.target as HTMLInputElement).value) })}
              onKeyUp={(e) => (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') && void save({ safetyMargin: Number((e.target as HTMLInputElement).value) })}
              aria-describedby={`${id}-margin-d`}
            />
            <p id={`${id}-margin-d`} className="text-[12px] text-muted">
              Predicted headroom must exceed the token estimate × this.
            </p>
          </div>
          <div>
            <label className="label" htmlFor={`${id}-attempts`}>
              Max attempts
            </label>
            <select id={`${id}-attempts`} className="field" value={policy.maxAttempts} onChange={(e) => void save({ maxAttempts: Number(e.target.value) })} disabled={saving}>
              {[1, 2, 3, 4, 5, 6, 8, 10].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? '(no fallback)' : ''}
                </option>
              ))}
            </select>
            <p className="mt-1 text-[12px] text-muted">Fallback is a safety net; each one counts as a prediction miss.</p>
          </div>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
        <section className="card rise p-6" aria-labelledby="weights-h">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="weights-h" className="text-[18px]">
                Scoring weights
              </h2>
              <p className="mt-1 text-[13px] text-muted">Relative importance when ranking candidates. Bars show each factor’s share.</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <button className="btn btn-sm btn-ghost" disabled={!weightsDirty} onClick={() => setDraftWeights(policy.weights)}>
                Reset
              </button>
              <button className="btn btn-sm btn-primary" disabled={!weightsDirty || saving} onClick={() => void save({ weights: draftWeights }, 'Weights saved')}>
                Save
              </button>
            </div>
          </div>
          <div className="mt-5 flex flex-col gap-5">
            {WEIGHTS.map((w) => {
              const v = draftWeights[w.key];
              return (
                <div key={w.key}>
                  <div className="flex items-baseline justify-between gap-2">
                    <label htmlFor={`${id}-w-${w.key}`} className="text-[14px] font-semibold text-ink">
                      {w.label}
                    </label>
                    <span className="num text-[12.5px] text-muted">
                      {v.toFixed(1)} · {Math.round((v / total) * 100)}%
                    </span>
                  </div>
                  <input
                    id={`${id}-w-${w.key}`}
                    type="range"
                    min={0}
                    max={5}
                    step={0.5}
                    value={v}
                    onChange={(e) => setDraftWeights((d) => (d ? { ...d, [w.key]: Number(e.target.value) } : d))}
                    className="mt-1 w-full"
                    aria-describedby={`${id}-w-${w.key}-d`}
                  />
                  <p id={`${id}-w-${w.key}-d`} className="text-[12.5px] text-muted">
                    {w.desc}
                  </p>
                </div>
              );
            })}
          </div>
          <div className="mt-6 flex h-2 overflow-hidden rounded-full" aria-hidden="true">
            {WEIGHTS.map((w, i) => (
              <span key={w.key} style={{ width: `${(draftWeights[w.key] / total) * 100}%`, background: 'var(--signal)', opacity: 1 - i * 0.12, transition: 'width var(--dur-2) var(--ease)' }} />
            ))}
          </div>
        </section>

        <section className="card rise p-6" aria-labelledby="virtual-h">
          <h2 id="virtual-h" className="text-[18px]">
            Virtual models
          </h2>
          <p className="mt-1 text-[13px] text-muted">
            Ask for a class instead of a model. Pin a target with <code className="mono text-ink">provider/model</code>.
          </p>
          <ul className="mt-4 flex flex-col divide-y divide-line">
            {!virtual && <li className="skeleton h-10" />}
            {virtual?.map((v) => (
              <li key={v.id} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-baseline sm:gap-4">
                <code className="mono w-36 shrink-0 text-[13px] font-semibold text-signal">{v.id}</code>
                <span className="text-[13.5px] text-ink-2">{v.desc}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="card rise mt-6 p-6" aria-labelledby="alias-h">
        <h2 id="alias-h" className="text-[18px]">
          Aliases
        </h2>
        <p className="mt-1 text-[13px] text-muted">Map familiar model names to a class so existing tools work unchanged.</p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[440px] text-left text-[13.5px]">
            <thead>
              <tr className="text-[12px] uppercase tracking-[0.1em] text-muted">
                <th className="py-2 font-semibold">Requested model</th>
                <th className="py-2 font-semibold">Routes to</th>
                <th className="py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {aliases.map(([from, to]) => (
                <tr key={from}>
                  <td className="mono py-2.5 text-ink">{from}</td>
                  <td className="mono py-2.5 text-signal">{to}</td>
                  <td className="py-2.5 text-right">
                    <button
                      className="btn btn-ghost btn-icon btn-danger !h-7 !w-7"
                      aria-label={`Remove alias ${from}`}
                      onClick={() => {
                        const next = { ...policy.aliases };
                        delete next[from];
                        void save({ aliases: next }, `Removed alias ${from}`);
                      }}
                    >
                      <IconTrash size={14} />
                    </button>
                  </td>
                </tr>
              ))}
              {!aliases.length && (
                <tr>
                  <td colSpan={3} className="py-4 text-muted">
                    No aliases.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <form
          className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            const f = aliasFrom.trim();
            const t = aliasTo.trim();
            if (!f || !t) return;
            void save({ aliases: { ...policy.aliases, [f]: t } }, `Alias ${f} → ${t}`);
            setAliasFrom('');
          }}
        >
          <div>
            <label className="label" htmlFor={`${id}-af`}>
              Model name
            </label>
            <input id={`${id}-af`} className="field mono" placeholder="gpt-4o-mini" value={aliasFrom} onChange={(e) => setAliasFrom(e.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor={`${id}-at`}>
              Target
            </label>
            <input id={`${id}-at`} className="field mono" list={`${id}-targets`} value={aliasTo} onChange={(e) => setAliasTo(e.target.value)} />
            <datalist id={`${id}-targets`}>
              {virtual?.map((v) => (
                <option key={v.id} value={v.id} />
              ))}
            </datalist>
          </div>
          <button className="btn" disabled={!aliasFrom.trim() || !aliasTo.trim() || saving}>
            <IconPlus size={15} /> Add alias
          </button>
        </form>
      </section>
    </>
  );
}
