import { useState, type FormEvent } from 'react';
import { ThemeToggle } from '../components/Shell';
import { IconCheck, IconCopy, IconLock } from '../components/Icons';
import { Mark } from '../components/Mark';
import { Eyebrow } from '../components/ui';
import { useCopy } from '../lib/hooks';
import { isPlausibleToken } from '../lib/token';
import type { Theme } from '../lib/theme';

/** Works from the suprov folder with no global install (`./suprov token` is the same; `-s` hides npm's banner). */
export const TOKEN_COMMAND = 'npm run -s token';

export function Login({ onConnect, error, theme, setTheme }: { onConnect: (t: string) => void; error?: string; theme: Theme; setTheme: (t: Theme) => void }) {
  const [value, setValue] = useState('');
  const [local, setLocal] = useState<string>();
  const { copied, copy } = useCopy();

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = value.trim().replace(/^Bearer\s+/i, '');
    if (!isPlausibleToken(t)) {
      setLocal('That does not look like an access token.');
      return;
    }
    setLocal(undefined);
    onConnect(t);
  }

  return (
    <div className="relative grid min-h-screen place-items-center px-4 py-12">
      <div className="absolute right-4 top-4">
        <ThemeToggle theme={theme} setTheme={setTheme} />
      </div>
      <main className="rise w-full max-w-[440px]">
        <div className="mb-8 flex flex-col items-center text-center">
          <Mark size={48} />
          <h1 className="mt-5 text-[32px] leading-tight">suprov</h1>
          <p className="mt-2 text-[15px] text-ink-2">Your local gateway that knows provider capacity before it calls.</p>
        </div>
        <form onSubmit={submit} className="card p-6 sm:p-7" aria-labelledby="connect-title">
          <Eyebrow>Connect</Eyebrow>
          <h2 id="connect-title" className="mt-3 text-[20px]">
            Unlock the dashboard
          </h2>
          <p className="mt-2 text-[14px] leading-relaxed text-muted">
            Paste the local access token, or open the one-time link that <code className="mono rounded bg-paper-2 px-1.5 py-0.5 text-[12.5px] text-ink">./suprov start</code> printed. To print the token, run this in the
            suprov folder:
          </p>
          <div className="mt-3 flex items-center gap-2 rounded-[var(--radius-sm)] border border-line bg-paper-2 py-1.5 pl-3 pr-1.5">
            <code className="mono min-w-0 flex-1 truncate text-[13px] text-ink">{TOKEN_COMMAND}</code>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy(TOKEN_COMMAND, 'cmd')} aria-label={`Copy the command ${TOKEN_COMMAND}`}>
              {copied === 'cmd' ? <IconCheck size={14} /> : <IconCopy size={14} />} {copied === 'cmd' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="mt-1.5 text-[12px] text-muted">
            Same as <code className="mono">./suprov token</code>. No global install needed.
          </p>
          <label htmlFor="token" className="label mt-5">
            Access token
          </label>
          <input
            id="token"
            className="field mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            placeholder="spv_…"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={!!(local || error)}
            aria-describedby="token-help"
          />
          {(local || error) && (
            <p className="fade mt-2 text-[13px] text-bad" role="alert">
              {local ?? error}
            </p>
          )}
          <button className="btn btn-primary mt-5 w-full" disabled={!value.trim()}>
            <IconLock size={16} /> Connect
          </button>
          <p id="token-help" className="mt-4 text-[12.5px] leading-relaxed text-muted">
            Kept in this tab’s session storage only — closing the tab forgets it. Nothing leaves your machine.
          </p>
        </form>
      </main>
    </div>
  );
}
