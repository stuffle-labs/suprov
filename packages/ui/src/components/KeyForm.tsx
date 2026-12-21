import { useId, useState, type FormEvent } from 'react';
import { ApiError } from '../lib/api';
import { useApp } from '../lib/app';
import { meters } from '../lib/headroom';
import { fieldProblem, STAGE_LABEL, stepStates, surfacesOf, TEST_STEPS } from '../lib/keyfields';
import type { KeyValidation, MaskedKey, ProviderView } from '../lib/types';
import { Bar } from './Gauge';
import { IconCheck, IconExternal, IconX } from './Icons';

/** Paste-a-key form: stores the key, validates it live and shows the quota it unlocked. */
export function KeyForm({
  provider: initial,
  onAdded,
  compact = false,
  providers = [],
}: {
  provider: ProviderView;
  onAdded?: (k: MaskedKey, v?: KeyValidation) => void;
  compact?: boolean;
  /** The whole catalogue, for the surface chooser of providers in a family (Google: AI Studio vs Vertex). */
  providers?: readonly ProviderView[];
}) {
  const { client } = useApp();
  const surfaces = surfacesOf(initial, providers);
  const [surfaceId, setSurfaceId] = useState(initial.id);
  const provider = surfaces.find((x) => x.id === surfaceId) ?? initial;
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const id = useId();
  const [secret, setSecret] = useState('');
  const [label, setLabel] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ key: MaskedKey; validation?: KeyValidation }>();

  const needsSecret = !provider.keyOptional;
  const problems = Object.fromEntries(provider.authFields.map((f) => [f.name, fieldProblem(f, fields[f.name])]).filter(([, v]) => v));
  const invalid = Object.keys(problems).length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const r = await client.addKey({
        providerId: provider.id,
        secret: secret.trim() || undefined,
        label: label.trim() || undefined,
        fields: cleanFields(fields),
        baseUrl: baseUrl.trim() || undefined,
      });
      setResult(r);
      setSecret('');
      onAdded?.(r.key, r.validation);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const v = result?.validation;
  const quota = v?.quota;
  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label={`Add a ${provider.displayName} key`}>
      {surfaces.length > 1 && (
        <fieldset className="flex flex-col gap-2">
          <legend className="label">Which {provider.family!.label} API is your key for?</legend>
          {surfaces.map((x) => (
            <label key={x.id} className={`flex cursor-pointer gap-2.5 rounded-[var(--radius-sm)] border p-3 text-[13px] ${x.id === provider.id ? 'border-signal bg-paper-2' : 'border-line'}`}>
              <input
                type="radio"
                name={`${id}-surface`}
                className="mt-0.5"
                checked={x.id === provider.id}
                onChange={() => {
                  setSurfaceId(x.id);
                  setFields({});
                  setTouched({});
                  setResult(undefined);
                  setError(undefined);
                }}
              />
              <span>
                <span className="block font-semibold text-ink">{x.family!.surface}</span>
                <span className="mt-0.5 block text-ink-2">{x.family!.summary}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div>
        <label className="label" htmlFor={`${id}-secret`}>
          API key {provider.keyOptional && <span className="font-normal text-muted">(optional)</span>}
        </label>
        <input
          id={`${id}-secret`}
          className="field mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={provider.keyOptional ? 'Leave empty for anonymous / local use' : 'Paste your key'}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          required={needsSecret}
        />
      </div>
      {provider.authFields.map((f) => {
        const problem = touched[f.name] ? problems[f.name] : undefined;
        return (
          <div key={`${provider.id}-${f.name}`}>
            <label className="label" htmlFor={`${id}-${f.name}`}>
              {f.label} {!f.required && <span className="font-normal text-muted">(optional)</span>}
            </label>
            {f.options?.length ? (
              <select id={`${id}-${f.name}`} className="field" value={fields[f.name] ?? f.default ?? ''} onChange={(e) => setFields((x) => ({ ...x, [f.name]: e.target.value }))}>
                {!f.required && !f.default && <option value="">—</option>}
                {f.options.map((o) => (
                  <option key={o}>{o}</option>
                ))}
              </select>
            ) : (
              <input
                id={`${id}-${f.name}`}
                className="field mono"
                placeholder={f.default ?? f['example'] ?? ''}
                required={f.required}
                maxLength={512}
                aria-invalid={!!problem}
                aria-describedby={`${id}-${f.name}-hint`}
                value={fields[f.name] ?? ''}
                onBlur={() => setTouched((t) => ({ ...t, [f.name]: true }))}
                onChange={(e) => setFields((x) => ({ ...x, [f.name]: e.target.value }))}
              />
            )}
            <p id={`${id}-${f.name}-hint`} className={`mt-1 text-[12px] ${problem ? 'text-bad' : 'text-muted'}`}>
              {problem ?? [f.description, f.default ? `Defaults to ${f.default}.` : ''].filter(Boolean).join(' ')}
            </p>
          </div>
        );
      })}
      {(provider.discovery === 'none' || provider.listing === 'catalogue') && (
        <div>
          <label className="label" htmlFor={`${id}-models`}>
            Model ids
          </label>
          <input
            id={`${id}-models`}
            className="field mono"
            placeholder={provider.listing === 'catalogue' ? 'Comma-separated deployment names — the listing is a catalogue, not your deployments' : "Comma-separated — this provider's API cannot list its models"}
            value={fields.models ?? ''}
            onChange={(e) => setFields((x) => ({ ...x, models: e.target.value }))}
          />
        </div>
      )}
      {!compact && (
        <div className={`grid gap-3 ${provider.local ? 'sm:grid-cols-2' : ''}`}>
          <div>
            <label className="label" htmlFor={`${id}-label`}>
              Label <span className="font-normal text-muted">(optional)</span>
            </label>
            <input id={`${id}-label`} className="field" placeholder="personal" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
          </div>
          {provider.local && (
            <div>
              <label className="label" htmlFor={`${id}-base`}>
                Base URL <span className="font-normal text-muted">(optional)</span>
              </label>
              <input id={`${id}-base`} className="field mono" type="url" placeholder="http://127.0.0.1:11434/v1" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
            </div>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn btn-primary" disabled={busy || (needsSecret && !secret.trim()) || invalid}>
          {busy ? 'Testing…' : 'Save & test'}
        </button>
        {provider.keysUrl && (
          <a className="btn btn-ghost btn-sm" href={provider.keysUrl} target="_blank" rel="noreferrer noopener">
            Get a key <IconExternal size={14} />
          </a>
        )}
      </div>
      {error && (
        <p className="fade flex items-start gap-2 text-[13px] text-bad" role="alert">
          <IconX size={16} className="mt-0.5 shrink-0" /> {error}
        </p>
      )}
      {v && (
        <div className={`fade rounded-[var(--radius-sm)] border p-3 text-[13px] ${v.ok ? 'border-transparent bg-[color-mix(in_srgb,var(--ok)_10%,transparent)]' : 'border-transparent bg-[color-mix(in_srgb,var(--bad)_10%,transparent)]'}`} role="status">
          <p className={`flex items-center gap-2 font-semibold ${v.ok ? 'text-ok' : 'text-bad'}`}>
            {v.ok ? <IconCheck size={16} /> : <IconX size={16} />} {v.stage ? STAGE_LABEL[v.stage] : v.ok ? 'Key works' : 'Key saved, but the test failed'}
          </p>
          <TestSteps v={v} />
          {v.hint && <p className="mt-2 text-ink">{v.hint}</p>}
          <p className="mt-1 text-[12px] text-muted">{v.message}</p>
          {quota && v.ok && (
            <div className="mt-3 flex flex-col gap-2">
              <p className="text-[12px] font-semibold uppercase tracking-[0.1em] text-muted">Unlocked quota</p>
              {meters(quota, provider.limits).map((m) => (
                <Bar key={m.key} label={m.label} ratio={m.ratio} remaining={m.remaining} limit={m.limit} unit={m.key === 'credits' ? '$' : undefined} />
              ))}
              {!meters(quota, provider.limits).length && <p className="text-ink-2">No published limit — capacity is learned from response headers as you use it.</p>}
            </div>
          )}
        </div>
      )}
    </form>
  );
}

/** Drops empty values so optional fields fall back to their catalogue defaults. */
function cleanFields(f: Record<string, string>): Record<string, string> | undefined {
  const out = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
  return Object.keys(out).length ? out : undefined;
}

/** Reach → key accepted → project → models listed, with the step that failed marked. */
export function TestSteps({ v }: { v: KeyValidation }) {
  const states = stepStates(v.stage ?? (v.ok ? 'ok' : 'upstream'));
  return (
    <ol className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[12px]" aria-label="Test steps">
      {TEST_STEPS.map((s, i) => (
        <li key={s.id} className={states[i] === 'ok' ? 'text-ok' : states[i] === 'bad' ? 'font-semibold text-bad' : 'text-muted'}>
          {states[i] === 'ok' ? '✓' : states[i] === 'bad' ? '✗' : '○'} {s.label}
          <span className="sr-only">{states[i] === 'ok' ? ' (passed)' : states[i] === 'bad' ? ' (failed)' : ' (not reached)'}</span>
        </li>
      ))}
    </ol>
  );
}
