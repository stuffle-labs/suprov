import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Sheet } from '../components/Dialog';
import { IconCheck, IconCpu, IconExternal, IconRefresh } from '../components/Icons';
import { KeyForm } from '../components/KeyForm';
import { KeyWizard } from '../components/KeyWizard';
import { ProviderFilterBar, useProviderFilter } from '../components/ProviderFilter';
import { Empty, PageHeader, PolicyBadges, useToast } from '../components/ui';
import { useApp } from '../lib/app';
import { limitSummary } from '../lib/format';
import { modelSummary } from '../lib/models';
import { useNow, usePoll } from '../lib/hooks';
import type { ProviderView } from '../lib/types';

type Group = 'daily' | 'monthly' | 'trial' | 'local' | 'self-host' | 'byo';

const GROUPS: Array<{ id: Group; label: string; blurb: string }> = [
  { id: 'daily', label: 'Daily free', blurb: 'Quotas that refill every day (or week). The backbone of a free stack.' },
  { id: 'monthly', label: 'Monthly credit', blurb: 'A token or dollar allowance that renews each month.' },
  { id: 'trial', label: 'Trial', blurb: 'One-time sign-up credit. Useful, but it runs out — suprov uses it last.' },
  { id: 'local', label: 'Local', blurb: 'Runtimes already running on this machine. No key, no quota, fully private.' },
  { id: 'self-host', label: 'Self-host', blurb: 'Run the model yourself and point suprov at it.' },
  { id: 'byo', label: 'Paid / BYO', blurb: 'Bring a paid key. Only used when free capacity is gone (if paid routing is on).' },
];

function groupOf(p: ProviderView): Group {
  if (p.freeTier === 'daily' || p.freeTier === 'weekly') return 'daily';
  if (p.freeTier === 'monthly') return 'monthly';
  if (p.freeTier === 'trial') return 'trial';
  if (p.freeTier === 'self-host' || p.local) return 'self-host';
  return 'byo';
}

const STATUS_RANK: Record<string, number> = { verified: 0, partial: 1, unverified: 2, experimental: 3 };

export function Onboarding() {
  const { client, info, refreshInfo } = useApp();
  const toast = useToast();
  const { data: providers, refresh, loading } = usePoll(() => client.providers(), 15_000);
  const [group, setGroup] = useState<Group>('daily');
  const [picked, setPicked] = useState<ProviderView>();
  const [scanning, setScanning] = useState(false);
  const now = useNow(5000);
  // The filter searches the whole catalogue (every tier) with the same chips as Providers; URL state is shared.
  const search = useProviderFilter(providers ?? [], [], now, { catalogue: true });

  const runtimes = info?.localRuntimes ?? [];
  const byGroup = useMemo(() => {
    const m = new Map<Group, ProviderView[]>(GROUPS.map((g) => [g.id, []]));
    for (const p of providers ?? []) {
      if (p.status === 'retired') continue;
      m.get(groupOf(p))!.push(p);
      if (runtimes.some((r) => r.providerId === p.id)) m.get('local')!.push(p);
    }
    for (const list of m.values()) list.sort((a, b) => Number(b.configured) - Number(a.configured) || Number(b.supported) - Number(a.supported) || (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || a.displayName.localeCompare(b.displayName));
    return m;
  }, [providers, runtimes]);

  const configured = (providers ?? []).filter((p) => p.configured).length;
  const step = configured === 0 ? 1 : 2;

  async function rescan() {
    setScanning(true);
    try {
      const r = await client.discover();
      await Promise.all([refreshInfo(), refresh()]);
      toast(r.localRuntimes.length ? 'ok' : 'info', r.localRuntimes.length ? `Found ${r.localRuntimes.length} local runtime(s)` : 'No local runtimes found on the default ports');
    } catch (e) {
      toast('bad', (e as Error).message);
    } finally {
      setScanning(false);
    }
  }

  const list = search.active ? search.result.items.slice().sort((a, b) => Number(b.supported) - Number(a.supported) || a.displayName.localeCompare(b.displayName)) : (byGroup.get(group) ?? []);
  const meta = GROUPS.find((g) => g.id === group)!;

  return (
    <>
      <PageHeader eyebrow="Get started" title="Stack free capacity, one key at a time">
        Pick providers, paste a key and suprov tests it live and shows the quota it unlocks. Start with two or three daily tiers — together they cover most personal use.
      </PageHeader>

      <ol className="rise mb-8 grid gap-3 sm:grid-cols-3" aria-label="Setup progress">
        {[
          ['Choose providers', 'Free tiers first'],
          ['Paste & test keys', configured ? `${configured} provider${configured === 1 ? '' : 's'} ready` : 'Validated live'],
          ['Connect a client', 'Base URL + token'],
        ].map(([t, s], i) => {
          const done = i + 1 < step || (i === 1 && configured > 0);
          const current = i + 1 === step;
          return (
            <li key={t} className={`card flex items-center gap-3 p-4 ${current ? 'ring-2 ring-[var(--glow)]' : ''}`} aria-current={current ? 'step' : undefined}>
              <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-[13px] font-bold ${done ? 'bg-signal text-signal-ink' : current ? 'border-2 border-signal text-signal' : 'border border-line-strong text-muted'}`}>
                {done ? <IconCheck size={16} /> : i + 1}
              </span>
              <span>
                <span className="block text-[14px] font-semibold text-ink">
                  {i === 2 ? (
                    <Link to="/connect" className="hover:underline">
                      {t}
                    </Link>
                  ) : (
                    t
                  )}
                </span>
                <span className="block text-[12.5px] text-muted">{s}</span>
              </span>
            </li>
          );
        })}
      </ol>

      <section className="card rise mb-8 p-5" aria-labelledby="wizard-title">
        <h2 id="wizard-title" className="mb-1 text-[16px]">
          Guided setup
        </h2>
        <p className="mb-4 text-[13.5px] text-muted">
          One provider at a time: the exact steps, the least-privilege key settings, where each extra field lives, then paste and test. The same guides are in docs/keys and in <code className="mono">suprov keys wizard</code>.
        </p>
        <KeyWizard providers={providers ?? []} onChanged={() => void Promise.all([refresh(), refreshInfo()])} />
      </section>

      <section className="card rise mb-8 flex flex-col gap-4 p-5 sm:flex-row sm:items-center" aria-labelledby="local-title">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] bg-glow text-signal">
          <IconCpu />
        </span>
        <div className="flex-1">
          <h2 id="local-title" className="text-[16px]">
            {runtimes.length ? `${runtimes.length} local runtime${runtimes.length === 1 ? '' : 's'} detected` : 'No local runtime detected'}
          </h2>
          <p className="mt-1 text-[13.5px] text-muted">
            {runtimes.length
              ? runtimes.map((r) => `${r.providerId} · ${r.models.length} model${r.models.length === 1 ? '' : 's'} at ${r.baseUrl}`).join('  ·  ')
              : 'suprov checks Ollama (11434), llama.cpp (8080), LM Studio (1234) and vLLM (8000). Start one and re-scan — local models are private and never run out.'}
          </p>
        </div>
        <button className="btn" onClick={rescan} disabled={scanning}>
          <IconRefresh size={16} className={scanning ? 'animate-spin' : ''} /> {scanning ? 'Scanning…' : 'Re-scan'}
        </button>
      </section>

      {providers && <ProviderFilterBar providers={providers} filter={{ ...search.filter, all: true }} set={(f) => search.set({ ...f, all: false })} shown={search.result.items.length} total={search.total} now={now} />}

      <div className={`mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between ${search.active ? 'hidden' : ''}`}>
        <div className="seg max-w-full overflow-x-auto" role="tablist" aria-label="Free tier type">
          {GROUPS.map((g) => (
            <button key={g.id} role="tab" aria-selected={group === g.id} aria-controls="tier-panel" id={`tab-${g.id}`} onClick={() => setGroup(g.id)}>
              {g.label}
              <span className="num ml-1.5 text-muted">{byGroup.get(g.id)?.length ?? 0}</span>
            </button>
          ))}
        </div>
      </div>
      {!search.active && <p className="mb-5 text-[14px] text-muted">{meta.blurb}</p>}

      <div id="tier-panel" role="tabpanel" aria-labelledby={`tab-${group}`}>
        {loading && !providers ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="skeleton h-52" />
            ))}
          </div>
        ) : list.length === 0 ? (
          <Empty title={search.active ? 'No provider matches these filters' : group === 'local' ? 'Nothing running locally' : 'No providers in this group'}>
            {group === 'local' ? 'Start Ollama, LM Studio, llama.cpp or vLLM, then press Re-scan.' : 'Add a YAML file to ~/.suprov/providers to extend the catalogue.'}
          </Empty>
        ) : (
          <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {list.map((p, i) => (
              <li key={p.id} className="rise" style={{ animationDelay: `${Math.min(i, 12) * 25}ms` }}>
                <ProviderPick p={p} detected={runtimes.some((r) => r.providerId === p.id)} onPick={() => setPicked(p)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      <Sheet open={!!picked} onClose={() => setPicked(undefined)} title={picked?.displayName ?? ''} eyebrow={picked ? GROUPS.find((g) => g.id === groupOf(picked))?.label : undefined}>
        {picked && (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap gap-2">
              {limitSummary(picked.limits).map((s) => (
                <span key={s} className="chip num">
                  {s}
                </span>
              ))}
            </div>
            {picked.limits.note && <p className="text-[13px] leading-relaxed text-muted">{picked.limits.note}</p>}
            <PolicyBadges policy={picked.policy} />
            {picked.signupUrl && (
              <p className="text-[14px] text-ink-2">
                No account yet?{' '}
                <a className="font-semibold text-signal hover:underline" href={picked.signupUrl} target="_blank" rel="noreferrer noopener">
                  Sign up <IconExternal size={13} className="inline" />
                </a>
              </p>
            )}
            <div className="divider" />
            {!picked.supported ? (
              <p className="text-[14px] text-muted">This provider’s API style ({picked.apiStyle}) is catalogued but not routable yet.</p>
            ) : (
              <KeyForm
                provider={picked}
                onAdded={(_, v) => {
                  void refresh();
                  void refreshInfo();
                  toast(v?.ok === false ? 'bad' : 'ok', v?.ok === false ? `Saved ${picked.displayName} key, but the test failed` : `${picked.displayName} is ready`);
                }}
              />
            )}
          </div>
        )}
      </Sheet>
    </>
  );
}

function ProviderPick({ p, detected, onPick }: { p: ProviderView; detected: boolean; onPick: () => void }) {
  const limits = limitSummary(p.limits).slice(0, 3);
  return (
    <article className="card group flex h-full flex-col p-5 transition-shadow" style={{ transitionDuration: 'var(--dur-2)' }}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[16px]">{p.displayName}</h3>
          <p className="mt-0.5 text-[12.5px] text-muted">
            {p.apiStyle} · {modelSummary(p).text}
          </p>
        </div>
        {p.configured ? (
          <span className="chip chip-ok chip-dot">ready</span>
        ) : detected ? (
          <span className="chip chip-signal chip-dot">detected</span>
        ) : (
          <span className={`chip ${p.status === 'verified' ? '' : 'chip-warn'}`} title="Catalogue verification status">
            {p.status}
          </span>
        )}
      </div>
      <div className="mt-4 flex min-h-[26px] flex-wrap gap-1.5">
        {limits.length ? (
          limits.map((s) => (
            <span key={s} className="num rounded-md bg-paper-2 px-2 py-1 text-[12px] font-semibold text-ink-2">
              {s}
            </span>
          ))
        ) : (
          <span className="text-[12.5px] text-muted">{p.local ? 'Unlimited — your hardware is the limit' : 'Limits learned at runtime'}</span>
        )}
      </div>
      <div className="mt-4">
        <PolicyBadges policy={p.policy} />
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-5">
        <button className="btn btn-primary btn-sm" onClick={onPick} disabled={!p.supported} aria-label={`${p.configured ? 'Add another key for' : 'Add a key for'} ${p.displayName}`}>
          {p.supported ? (p.configured ? 'Add another key' : p.keyOptional ? 'Enable' : 'Paste key') : 'Not yet supported'}
        </button>
        {p.signupUrl && (
          <a className="btn btn-ghost btn-sm" href={p.signupUrl} target="_blank" rel="noreferrer noopener" aria-label={`Sign up for ${p.displayName} (opens in a new tab)`}>
            Sign up <IconExternal size={13} />
          </a>
        )}
        {p.keysUrl && (
          <a className="btn btn-ghost btn-sm" href={p.keysUrl} target="_blank" rel="noreferrer noopener" aria-label={`${p.displayName} API keys page (opens in a new tab)`}>
            Keys <IconExternal size={13} />
          </a>
        )}
      </div>
    </article>
  );
}
