import { useMemo, useState } from 'react';
import { AreaChart, Donut, fillBuckets, shade } from '../components/Charts';
import { Empty, PageHeader, Stat } from '../components/ui';
import { useApp } from '../lib/app';
import { compact, pct, usd } from '../lib/format';
import { usePoll } from '../lib/hooks';
import type { UsageBucket } from '../lib/types';

type Period = 'day' | 'week' | 'month' | 'all';
const PERIODS: Array<{ id: Period; label: string }> = [
  { id: 'day', label: '24h' },
  { id: 'week', label: '7d' },
  { id: 'month', label: '30d' },
  { id: 'all', label: 'All' },
];

export function UsagePage() {
  const { client } = useApp();
  const [period, setPeriod] = useState<Period>('day');
  const [metric, setMetric] = useState<'requests' | 'tokens'>('requests');
  const { data: u, error } = usePoll(() => client.usage(period), 15_000, [period]);

  const series = useMemo(() => {
    if (!u?.series) return undefined;
    const bucket = u.bucketMs ?? 3_600_000;
    const since = u.since || (u.series[0]?.t ?? Date.now());
    return fillBuckets<UsageBucket>(u.series, since, Date.now(), bucket, (t) => ({ t, requests: 0, tokens: 0, failures: 0 }));
  }, [u]);

  const tick = (t: number) => {
    const d = new Date(t);
    return period === 'day' ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  const share = useMemo(() => {
    const rows = [...(u?.byProvider ?? [])].sort((a, b) => b.requests - a.requests);
    const top = rows.slice(0, 6);
    const rest = rows.slice(6).reduce((s, r) => s + r.requests, 0);
    return [...top.map((r) => ({ label: r.providerId, value: r.requests, r })), ...(rest ? [{ label: 'other', value: rest, r: undefined }] : [])];
  }, [u]);

  if (error && !u) return <Empty title="Could not load usage">{error.message}</Empty>;

  const tokens = u ? u.promptTokens + u.completionTokens : 0;
  const successRate = u && u.requests ? u.succeeded / u.requests : undefined;

  return (
    <>
      <PageHeader
        eyebrow="Usage"
        title="What your free stack delivered"
        actions={
          <div className="seg" role="group" aria-label="Period">
            {PERIODS.map((p) => (
              <button key={p.id} aria-pressed={period === p.id} onClick={() => setPeriod(p.id)}>
                {p.label}
              </button>
            ))}
          </div>
        }
      >
        Requests and tokens served, what they would have cost at the providers' published prices (where known), and how often capacity predictions were wrong.
      </PageHeader>

      {!u ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="skeleton h-28" />
          ))}
        </div>
      ) : (
        <>
          <div className="rise grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Requests" value={compact(u.requests)} hint={successRate !== undefined ? `${pct(successRate, 1)} succeeded` : 'No traffic yet'} />
            <Stat label="Tokens" value={compact(tokens)} hint={`${compact(u.promptTokens)} in · ${compact(u.completionTokens)} out`} />
            <Stat label="Saved at list price" value={<span className="text-signal">{usd(u.savedUsd)}</span>} hint={`List price ${usd(u.referenceCostUsd)} · paid ${usd(u.costUsd)} (models with a known price only)`} />
            <Stat label="Prediction misses" value={pct(u.predictionMissRate, 1)} hint={`${u.predictionMisses} of ${u.attempts} attempts`} />
          </div>

          <div className="mt-6 grid gap-6 lg:grid-cols-[1.6fr_1fr]">
            <section className="card rise p-6" aria-labelledby="ts-h">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <h2 id="ts-h" className="text-[18px]">
                  {metric === 'requests' ? 'Requests' : 'Tokens'} over time
                </h2>
                <div className="seg" role="group" aria-label="Metric">
                  <button aria-pressed={metric === 'requests'} onClick={() => setMetric('requests')}>
                    Requests
                  </button>
                  <button aria-pressed={metric === 'tokens'} onClick={() => setMetric('tokens')}>
                    Tokens
                  </button>
                </div>
              </div>
              {series && series.length ? (
                <AreaChart label={`${metric} over time`} points={series.map((b) => ({ t: b.t, v: b[metric] }))} tickFormat={tick} />
              ) : (
                <p className="py-12 text-center text-[14px] text-muted">{u.series ? 'No requests in this period yet.' : 'This gateway does not report a time series.'}</p>
              )}
            </section>

            <section className="card rise p-6" aria-labelledby="share-h">
              <h2 id="share-h" className="text-[18px]">
                Share by provider
              </h2>
              {share.length ? (
                <div className="mt-4 flex flex-col items-center gap-5 sm:flex-row lg:flex-col xl:flex-row">
                  <Donut parts={share} />
                  <ul className="flex w-full flex-col gap-2 text-[13px]">
                    {share.map((s, i) => (
                      <li key={s.label} className="flex items-center gap-2">
                        <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: shade(i) }} aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate text-ink">{s.label}</span>
                        <span className="num text-muted">{pct(s.value / (u.requests || 1))}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="py-12 text-center text-[14px] text-muted">No routed requests yet.</p>
              )}
            </section>
          </div>

          <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_1.6fr]">
            <section className="card rise p-6" aria-labelledby="miss-h">
              <h2 id="miss-h" className="text-[18px]">
                Prediction-miss rate
              </h2>
              <div className="mt-4 flex items-end gap-3">
                <span className="num text-[44px] font-[650] leading-none tracking-[-0.04em] text-ink">{pct(u.predictionMissRate, 1)}</span>
                <span className={`chip mb-1 ${u.predictionMissRate < 0.02 ? 'chip-ok' : u.predictionMissRate < 0.1 ? 'chip-warn' : 'chip-bad'}`}>
                  {u.attempts === 0 ? 'no data' : u.predictionMissRate < 0.02 ? 'excellent' : u.predictionMissRate < 0.1 ? 'fair' : 'needs attention'}
                </span>
              </div>
              <p className="mt-4 text-[13.5px] leading-relaxed text-ink-2">
                A <strong>miss</strong> is a call suprov sent because it predicted headroom, but the provider still answered with a rate-limit or quota error, forcing a fallback. Other routers discover
                exhaustion this way on every call; suprov counts it as a mistake and learns the real limit from it.
              </p>
              <dl className="mt-4 grid grid-cols-2 gap-2 text-[12.5px]">
                {[
                  ['Since start', `${u.router.predictionMisses} / ${u.router.attempts}`],
                  ['No capacity (503)', String(u.router.noCapacity)],
                ].map(([k, v]) => (
                  <div key={k} className="rounded-[var(--radius-sm)] bg-paper-2 px-3 py-2">
                    <dt className="text-muted">{k}</dt>
                    <dd className="num mt-0.5 font-semibold text-ink">{v}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="card rise overflow-hidden p-0" aria-labelledby="tbl-h">
              <h2 id="tbl-h" className="px-6 pt-6 text-[18px]">
                Providers
              </h2>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[480px] text-left text-[13.5px]">
                  <thead className="text-[12px] uppercase tracking-[0.1em] text-muted">
                    <tr>
                      <th className="px-6 py-2 font-semibold">Provider</th>
                      <th className="px-3 py-2 text-right font-semibold">Requests</th>
                      <th className="px-3 py-2 text-right font-semibold">Tokens</th>
                      <th className="px-3 py-2 text-right font-semibold">Failures</th>
                      <th className="px-6 py-2 text-right font-semibold">Avg latency</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {u.byProvider.map((r) => (
                      <tr key={r.providerId}>
                        <td className="px-6 py-2.5 font-semibold text-ink">{r.providerId}</td>
                        <td className="num px-3 py-2.5 text-right">{compact(r.requests)}</td>
                        <td className="num px-3 py-2.5 text-right">{compact(r.tokens)}</td>
                        <td className={`num px-3 py-2.5 text-right ${r.failures ? 'text-bad' : ''}`}>{r.failures}</td>
                        <td className="num px-6 py-2.5 text-right">{r.avgLatencyMs} ms</td>
                      </tr>
                    ))}
                    {!u.byProvider.length && (
                      <tr>
                        <td colSpan={5} className="px-6 py-6 text-center text-muted">
                          Nothing yet — try the test prompt on the Connect screen.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </>
      )}
    </>
  );
}
