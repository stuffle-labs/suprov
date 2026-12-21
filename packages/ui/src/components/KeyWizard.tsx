import { useEffect, useMemo, useState, type ClipboardEvent } from 'react';
import { useApp } from '../lib/app';
import { catalogueLink, fetchKeyGuides, KEY_GOALS, loadProgress, saveProgress, type GuideProgress, type KeyGoalId, type KeyGuide } from '../lib/keyGuides';
import type { KeyValidation, ProviderView } from '../lib/types';
import { IconCheck, IconExternal, IconKey } from './Icons';
import { KeyForm } from './KeyForm';

type Outcome = { id: string; result: 'ok' | 'failed' | 'skipped'; message?: string };

/** Clears the clipboard after a key is pasted into a masked field (best effort; browsers may refuse). */
function clearClipboardAfterSecretPaste(e: ClipboardEvent<HTMLDivElement>) {
  const t = e.target as HTMLInputElement;
  if (t?.tagName !== 'INPUT' || t.type !== 'password') return;
  setTimeout(() => void navigator.clipboard?.writeText('').catch(() => undefined), 0);
}

/**
 * Guided "Get started" flow: pick a goal, then one provider at a time: the guide's steps and field help, the
 * catalogue keys page in a new tab, the masked key form, live validation and what it unlocked.
 */
export function KeyWizard({ providers, onChanged }: { providers: ProviderView[]; onChanged: () => void }) {
  const { client } = useApp();
  const [guides, setGuides] = useState<KeyGuide[]>();
  const [error, setError] = useState<string>();
  const [goal, setGoal] = useState<KeyGoalId>('free-chat');
  const [running, setRunning] = useState(false);
  const [index, setIndex] = useState(0);
  const [progress, setProgress] = useState<GuideProgress>(() => loadProgress());
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);

  useEffect(() => {
    fetchKeyGuides(client).then(setGuides, (e: Error) => setError(e.message));
  }, [client]);

  const byId = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const queue = useMemo(
    () => (guides ?? []).filter((g) => g.goals.includes(goal) && byId.get(g.id)?.supported && !byId.get(g.id)?.configured && !progress.done.includes(g.id)),
    // Recomputed only when a run starts or the goal changes, so finishing a provider does not reshuffle the queue.
    [guides, goal, running],
  );

  function record(o: Outcome) {
    setOutcomes((x) => [...x.filter((y) => y.id !== o.id), o]);
    const next: GuideProgress = {
      done: o.result === 'ok' ? [...new Set([...progress.done, o.id])] : progress.done,
      skipped: o.result === 'skipped' ? [...new Set([...progress.skipped, o.id])] : progress.skipped.filter((s) => s !== o.id),
    };
    setProgress(next);
    saveProgress(next);
  }

  if (error) return <p className="text-[13.5px] text-muted">Guided setup is unavailable ({error}). Use the provider cards below.</p>;
  if (!guides) return <div className="skeleton h-28" />;

  if (!running) {
    return (
      <div className="flex flex-col gap-4">
        <fieldset>
          <legend className="label">What do you want keys for?</legend>
          <div className="seg max-w-full overflow-x-auto" role="radiogroup" aria-label="Goal">
            {KEY_GOALS.map((g) => (
              <button key={g.id} type="button" role="radio" aria-checked={goal === g.id} onClick={() => setGoal(g.id)} title={g.blurb}>
                {g.label}
              </button>
            ))}
          </div>
        </fieldset>
        <p className="text-[13.5px] text-muted">
          {queue.length ? `${queue.length} provider${queue.length === 1 ? '' : 's'} to set up, best free capacity per minute first: ${queue.slice(0, 4).map((g) => g.displayName).join(', ')}${queue.length > 4 ? '…' : ''}` : 'Everything for this goal is set up (or not routable yet).'}
          {progress.skipped.length > 0 && ` · ${progress.skipped.length} skipped earlier`}
        </p>
        <div>
          <button className="btn btn-primary" disabled={!queue.length} onClick={() => (setIndex(0), setOutcomes([]), setRunning(true))}>
            <IconKey size={16} /> Start guided setup
          </button>
        </div>
      </div>
    );
  }

  const g = queue[index];
  if (!g) {
    return (
      <div className="flex flex-col gap-3" role="status">
        <h3 className="text-[16px]">Summary</h3>
        <ul className="flex flex-col gap-1 text-[13.5px]">
          {outcomes.map((o) => (
            <li key={o.id} className={o.result === 'ok' ? 'text-ok' : o.result === 'failed' ? 'text-bad' : 'text-muted'}>
              {o.result === 'ok' ? '✓' : o.result === 'failed' ? '✗' : '○'} {byId.get(o.id)?.displayName ?? o.id}
              {o.message ? `: ${o.message}` : o.result === 'skipped' ? ': skipped' : ''}
            </li>
          ))}
          {!outcomes.length && <li className="text-muted">No changes.</li>}
        </ul>
        <div>
          <button className="btn" onClick={() => setRunning(false)}>
            Done
          </button>
        </div>
      </div>
    );
  }

  const provider = byId.get(g.id)!;
  const keys = catalogueLink(g, 'keys');
  const signup = catalogueLink(g, 'signup');
  const advance = () => setIndex((i) => i + 1);
  return (
    <div className="flex flex-col gap-4" aria-live="polite">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[17px]">
          <span className="num text-muted">
            {index + 1}/{queue.length}
          </span>{' '}
          {g.displayName}
        </h3>
        <span className="text-[12.5px] text-muted">about {g.minutes} min</span>
      </div>
      {g.badges.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Terms">
          {g.badges.map((b) => (
            <li key={b.id} className={`chip ${b.good ? 'chip-ok' : 'chip-warn'}`}>
              {b.label}
            </li>
          ))}
        </ul>
      )}
      <p className="text-[13px] text-muted">You do the sign-in, 2FA, CAPTCHA and any card step on the provider's site. Paste the key only into the masked field below.</p>
      {g.signup && <p className="text-[13.5px] text-ink-2">{g.signup}</p>}
      <ol className="ml-5 list-decimal text-[14px] leading-relaxed text-ink-2" aria-label="Steps">
        {g.steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        {keys && (
          <a className="btn btn-sm" href={keys} target="_blank" rel="noopener noreferrer" aria-label={`Open the ${g.displayName} keys page (new tab)`}>
            Open keys page <IconExternal size={13} />
          </a>
        )}
        {signup && signup !== keys && (
          <a className="btn btn-ghost btn-sm" href={signup} target="_blank" rel="noopener noreferrer" aria-label={`Sign up for ${g.displayName} (new tab)`}>
            Sign up <IconExternal size={13} />
          </a>
        )}
      </div>
      {g.leastPrivilege.length > 0 && (
        <div>
          <p className="label">Least privilege</p>
          <ul className="ml-5 list-disc text-[13.5px] text-ink-2">
            {g.leastPrivilege.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
      )}
      {g.fields.length > 0 && (
        <dl className="grid gap-2 text-[13px]" aria-label="Where to find each field">
          {g.fields.map((f) => (
            <div key={f.name}>
              <dt className="font-semibold text-ink">
                {f.label}
                {!f.required && <span className="font-normal text-muted"> (optional)</span>}
              </dt>
              <dd className="text-muted">
                {f.where ?? f.description}
                {f['example'] ? ` e.g. ${f['example']}` : f.patternHint ? ` (${f.patternHint})` : ''}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {(g.training || g.card || g.freeTerms) && (
        <ul className="text-[12.5px] text-muted">
          {g.training && <li>Training: {g.training}</li>}
          {g.card && <li>Card: {g.card}</li>}
          {g.freeTerms && <li>Free terms: {g.freeTerms}</li>}
        </ul>
      )}
      <div className="divider" />
      {g.secretInput === 'file' ? (
        <p className="text-[13.5px] text-muted">This provider's secret is a credentials file. Add it with <code className="mono">suprov keys wizard --provider {g.id}</code>, which reads the file locally.</p>
      ) : (
        <div onPasteCapture={clearClipboardAfterSecretPaste}>
          <KeyForm
            key={g.id}
            provider={provider}
            compact
            onAdded={(_, v?: KeyValidation) => {
              record({ id: g.id, result: v?.ok === false ? 'failed' : 'ok', message: v?.ok === false ? v.message : v?.modelsFound !== undefined ? `${v.modelsFound} models` : undefined });
              onChanged();
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary btn-sm" onClick={advance} disabled={!outcomes.some((o) => o.id === g.id)}>
          <IconCheck size={15} /> Next
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => (outcomes.some((o) => o.id === g.id) || record({ id: g.id, result: 'skipped' }), advance())}>
          Skip
        </button>
        <button className="btn btn-ghost btn-sm" onClick={() => setIndex(queue.length)}>
          Finish
        </button>
      </div>
    </div>
  );
}
